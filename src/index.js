import { BlueskyUtil } from './bluesky-util.js';
import { GoogleGenerativeAI, GoogleGenerativeAIResponseError } from '@google/generative-ai';
import { PhotonImage, resize, SamplingFilter } from '@cf-wasm/photon';
import { Buffer } from 'node:buffer';
import {
	buildSimpleReplyPrompt,
	buildHistoryContext,
	buildEvaluationPrompt,
	buildReminderPrompt,
	buildWalkingPadEvaluationPrompt,
} from './prompts.js';

const PROCESSED_RECORD_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const PROCESSED_RECORD_LIMIT = 500;
const IMAGE_MAX_DIMENSION = 320;
const IMAGE_GRID_MAX_DIMENSION = 800;
const IMAGE_JPEG_QUALITY = 50;
const POST_SEARCH_OVERLAP_MS = 60 * 60 * 1000;
const GEMINI_COOLDOWN_KEY = 'gemini_cooldown_until';
const GEMINI_COOLDOWN_MS = 60 * 60 * 1000;
const BSKY_POST_MAX_LENGTH = 300;
const SIMPLE_REPLY_MAX_LENGTH = 50;
// 休息日として扱い、継続が途切れないとみなす最大日数
const MAX_REST_DAYS = 2;

// 投稿の種類。継続日数・履歴は種類ごとに別のKVキーで管理する
const POST_KIND_TRAINING = 'training';
const POST_KIND_WALKINGPAD = 'walkingpad';
const HISTORY_KEY_PREFIXES = {
	[POST_KIND_TRAINING]: 'exercise_history_',
	[POST_KIND_WALKINGPAD]: 'walkingpad_history_',
};

const TRAINING_HASHTAG = '#青空筋トレ部';
const TRAINING_SEARCH_LIMIT = 20;
const WALKINGPAD_HASHTAG = '#WalkingPad';
// WalkingPadは1日1回（深夜2時）の自動投稿のため、クールダウン等で取りこぼしても拾えるよう固定幅で検索する
const WALKINGPAD_SEARCH_WINDOW_MS = 48 * 60 * 60 * 1000;
const WALKINGPAD_SEARCH_LIMIT = 5;
// この歩数以上のWalkingPad記録のみ、リマインダーのタイマーをリセットする
const WALKINGPAD_REMINDER_RESET_MIN_STEPS = 5000;

class GeminiCooldownError extends Error {
	constructor(cooldownUntil) {
		super('GEMINI_COOLDOWN_ACTIVE');
		this.name = 'GeminiCooldownError';
		this.cooldownUntil = cooldownUntil;
	}
}

// 投稿内容に起因するGeminiエラー（再試行しても成功しないためクールダウン対象外）
class GeminiPostError extends Error {
	constructor(cause) {
		super('GEMINI_POST_ERROR');
		this.name = 'GeminiPostError';
		this.cause = cause;
	}
}

/**
 * 日本時間（JST）のDateオブジェクトを取得
 * @returns {Date} 日本時間のDateオブジェクト
 */
function getJSTDate() {
	const now = new Date();
	// UTC時刻に9時間を加算してJSTに変換
	return new Date(now.getTime() + 9 * 60 * 60 * 1000);
}

/**
 * 日本時間の時間帯を判定
 * @param {Date} jstDate 日本時間のDateオブジェクト
 * @returns {string} 時間帯（'朝', '昼', '夜'）
 */
function getTimeOfDay(jstDate) {
	const hour = jstDate.getHours();
	// 6～11時：朝
	if (hour >= 6 && hour < 11) {
		return '朝';
	}
	// 11～18時：昼
	if (hour >= 11 && hour < 18) {
		return '昼';
	}
	// 18～翌6時：夜
	return '夜';
}

/**
 * 日本時間を運動記録用の日付（YYYY-MM-DD）に変換
 * 深夜3時より前は前日扱いとする
 * @param {Date} jstDate 日本時間のDateオブジェクト
 * @returns {string} YYYY-MM-DD形式の日付文字列
 */
function getExerciseDate(jstDate) {
	const hour = jstDate.getHours();
	let targetDate = new Date(jstDate);
	
	// 深夜0時～3時の場合は前日扱い
	if (hour < 3) {
		targetDate.setDate(targetDate.getDate() - 1);
	}
	
	const year = targetDate.getFullYear();
	const month = String(targetDate.getMonth() + 1).padStart(2, '0');
	const day = String(targetDate.getDate()).padStart(2, '0');
	
	return `${year}-${month}-${day}`;
}

/**
 * 投稿日時から継続日数を計算
 * @param {string} currentPostCreatedAt 現在の投稿のcreatedAt（ISO 8601形式）
 * @param {string|null} lastTrainingDate 前回の運動記録日（YYYY-MM-DD形式）
 * @param {number} previousConsecutiveDays 前回の継続日数
 * @returns {number} 新しい継続日数
 */
function calculateConsecutiveDays(currentPostCreatedAt, lastTrainingDate, previousConsecutiveDays) {
	// 投稿日時をUTC → JSTに変換
	const postDate = new Date(currentPostCreatedAt);
	const jstPostDate = new Date(postDate.getTime() + 9 * 60 * 60 * 1000);
	
	// 運動記録用の日付を取得（深夜3時区切り）
	const currentExerciseDate = getExerciseDate(jstPostDate);
	
	// 初回の場合
	if (!lastTrainingDate) {
		return 1;
	}
	
	// 同じ日の場合は継続日数を維持
	if (currentExerciseDate === lastTrainingDate) {
		return previousConsecutiveDays;
	}
	
	// 前回の日付から日数差を計算
	const lastDate = new Date(lastTrainingDate + 'T00:00:00+09:00');
	const currentDate = new Date(currentExerciseDate + 'T00:00:00+09:00');
	const daysDiff = Math.floor((currentDate - lastDate) / (24 * 60 * 60 * 1000));
	
	// 翌日、または休息日（MAX_REST_DAYS日以内）を挟んだ場合は継続日数を増やす
	if (daysDiff >= 1 && daysDiff <= MAX_REST_DAYS + 1) {
		return previousConsecutiveDays + 1;
	}
	
	// それ以上空いた場合はリセット
	return 1;
}

/**
 * WalkingPadの自動投稿から記録を読み取る
 * 例: 「歩数 8,421歩 ／ 距離 5.62km ／ 時間 1時間32分（2セッション）」
 * @param {string} text 投稿テキスト
 * @returns {{ steps: number|null, distanceKm: number|null, minutes: number|null, sessions: number|null }}
 */
function parseWalkingPadRecord(text) {
	const toNumber = (value) => {
		if (value === undefined) {
			return null;
		}
		const number = Number(value.replace(/,/g, ''));
		return Number.isFinite(number) ? number : null;
	};

	const stepsMatch = text.match(/歩数\s*([\d,]+)\s*歩/);
	const distanceMatch = text.match(/距離\s*([\d.,]+)\s*km/i);
	const timeMatch = text.match(/時間\s*((?:\d+\s*時間)?\s*(?:\d+\s*分)?\s*(?:\d+\s*秒)?)/);
	const sessionsMatch = text.match(/(\d+)\s*セッション/);

	let minutes = null;
	if (timeMatch && /\d/.test(timeMatch[1])) {
		const hours = Number(timeMatch[1].match(/(\d+)\s*時間/)?.[1] ?? 0);
		const mins = Number(timeMatch[1].match(/(\d+)\s*分/)?.[1] ?? 0);
		const secs = Number(timeMatch[1].match(/(\d+)\s*秒/)?.[1] ?? 0);
		minutes = hours * 60 + mins + Math.round(secs / 60);
	}

	return {
		steps: toNumber(stepsMatch?.[1]),
		distanceKm: toNumber(distanceMatch?.[1]),
		minutes,
		sessions: toNumber(sessionsMatch?.[1]),
	};
}

/**
 * 運動記録日（YYYY-MM-DD）を曜日付きの表示用文字列に変換
 * @param {string} exerciseDate YYYY-MM-DD形式の日付
 * @returns {string} 例: 2026-12-10（木）
 */
function formatExerciseDateLabel(exerciseDate) {
	const [year, month, day] = exerciseDate.split('-').map(Number);
	const weekday = ['日', '月', '火', '水', '木', '金', '土'][new Date(Date.UTC(year, month - 1, day)).getUTCDay()];
	return `${exerciseDate}（${weekday}）`;
}

export default {
	async scheduled(event, env, ctx) {
		try {
			await handleScheduled(env);
		} catch (error) {
			if (error instanceof GeminiCooldownError) {
				return;
			}
			console.error('Scheduled handler error:', error);
		}
	},

	async fetch(request, env, ctx) {
		return new Response('Exercise Trainer Bot is running!', { status: 200 });
	},
};

async function handleScheduled(env) {
	const bsky = new BlueskyUtil(env);
	try {
		await runScheduled(env, bsky);
	} finally {
		await bsky.flushSession();
	}
}

async function runScheduled(env, bsky) {
	if (!await bsky.loadSession()) {
		throw new Error('Bluesky session is unavailable');
	}
	const geminiState = await loadGeminiCooldownState(env);
	assertGeminiAvailable(geminiState, { scope: 'scheduled-handler' });

	const now = new Date();
	const lastEvaluationTime = await getLastEvaluationTime(env);
	const trainingSince = lastEvaluationTime
		? new Date(lastEvaluationTime.getTime() - POST_SEARCH_OVERLAP_MS).toISOString()
		: new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
	const until = now.toISOString();

	// 処理済みポストのURIを取得
	// ハッシュタグ付きのメンションは検索と通知の両方に現れるため、両方の記録を参照して二重返信を防ぐ
	const processedPosts = await loadProcessedEntries('processed_posts', env);
	const processedNotifications = await loadProcessedEntries('processed_notifications', env);

	// 検索制限を削減してAPI呼び出しを軽量化
	const searchTargets = [
		{ kind: POST_KIND_TRAINING, query: TRAINING_HASHTAG, limit: TRAINING_SEARCH_LIMIT, since: trainingSince },
		{
			kind: POST_KIND_WALKINGPAD,
			query: WALKINGPAD_HASHTAG,
			limit: WALKINGPAD_SEARCH_LIMIT,
			since: new Date(now.getTime() - WALKINGPAD_SEARCH_WINDOW_MS).toISOString(),
		},
	];

	// リマインダーのタイマーをリセットする投稿のうち最新の投稿時刻
	let latestPostTime = null;

	for (const target of searchTargets) {
		if (isGeminiCooldownActive(geminiState)) {
			break;
		}

		const posts = await bsky.searchPosts({
			query: target.query,
			limit: target.limit,
			author: env.CHECK_BSKY_DID,
			since: target.since,
			until,
		});

		const postTime = await processHashtagPosts(
			posts?.data?.posts ?? [],
			target.kind,
			env,
			bsky,
			geminiState,
			processedPosts,
			processedNotifications
		);
		if (postTime && (!latestPostTime || postTime > latestPostTime)) {
			latestPostTime = postTime;
		}
	}

	// 検索の重複期間に含まれる古い投稿で最終評価時刻を巻き戻さないようにする
	if (latestPostTime && (!lastEvaluationTime || latestPostTime > lastEvaluationTime)) {
		await updateLastEvaluationTime(latestPostTime.toISOString(), env);
	}

	await saveProcessedEntries(processedPosts, env);

	if (isGeminiCooldownActive(geminiState)) {
		return;
	}

	await handleNotifications(env, bsky, geminiState, processedPosts, processedNotifications);
	
	await checkAndSendReminder(env, bsky, geminiState);
}

/**
 * ハッシュタグ検索でヒットした投稿を評価して返信する
 * @returns {Promise<Date|null>} リマインダーのタイマーをリセットする投稿のうち最新の投稿時刻
 */
async function processHashtagPosts(posts, kind, env, bsky, geminiState, processedPosts, processedNotifications) {
	let latestPostTime = null;

	for (const post of posts) {
		// 既に処理済みのポストはスキップ
		if (processedPosts.uris.has(post.uri) || processedNotifications.uris.has(post.uri)) {
			continue;
		}

		try {
			const postData = {
				text: post.record.text,
				created_at: post.record.createdAt,
				author: post.author.did,
				uri: post.uri,
				images: extractImageUrls(post.embed),
			};

			if (kind === POST_KIND_WALKINGPAD) {
				postData.walkingPadRecord = parseWalkingPadRecord(postData.text);
				if (postData.walkingPadRecord.steps === null) {
					console.warn(JSON.stringify({ message: 'Could not parse WalkingPad steps', postUri: post.uri }));
				}
			}

			let result;
			try {
				result = await analyzeWithGemini(postData, env, geminiState, { kind });
			} catch (error) {
				if (error instanceof GeminiCooldownError) {
					break;
				}
				if (error instanceof GeminiPostError) {
					// 再試行しても成功しないため処理済みとして諦める
					markProcessedEntry(processedPosts, post.uri);
				}
				throw error;
			}

			await bsky.postReply(result.text, post.uri, post.cid);

			// 返信に成功してから履歴を保存する
			await saveExerciseHistory(postData.author, result.history, env, kind);

			// 処理完了後、KVに記録
			markProcessedEntry(processedPosts, post.uri);

			// WalkingPadは一定以上歩いた日のみリマインダーのタイマーをリセットする
			const resetsReminder = kind !== POST_KIND_WALKINGPAD
				|| (postData.walkingPadRecord.steps ?? 0) >= WALKINGPAD_REMINDER_RESET_MIN_STEPS;
			if (resetsReminder) {
				const postTime = new Date(postData.created_at);
				if (!latestPostTime || postTime > latestPostTime) {
					latestPostTime = postTime;
				}
			}
		} catch (error) {
			console.error('Error processing post:', error.message);
		}
	}

	return latestPostTime;
}

async function analyzeWithGemini(postData, env, geminiState, { isSimpleReply = false, kind = POST_KIND_TRAINING } = {}) {
	assertGeminiAvailable(geminiState, {
		scope: isSimpleReply ? 'simple-reply' : 'post-evaluation',
		postUri: postData.uri,
	});

	const genAI = new GoogleGenerativeAI(env.GOOGLE_API_KEY);
	const modelName = env.GEMINI_MODEL || 'gemini-2.5-flash';
	
	let model;
	try {
		model = genAI.getGenerativeModel({ model: modelName });
	} catch (error) {
		await activateGeminiCooldown(env, geminiState, error, {
			scope: 'get-generative-model',
			postUri: postData.uri,
			modelName,
		});
		throw new GeminiCooldownError(geminiState.cooldownUntil);
	}

	// 日本時間を取得して時間帯を判定
	const jstDate = getJSTDate();
	const timeOfDay = getTimeOfDay(jstDate);
	const formattedTime = jstDate.toLocaleString('ja-JP', { hour12: false });

	// 会話の続きの場合は簡単な返答用プロンプト
	let prompt;
	let shouldSaveHistory = false;
	
	if (isSimpleReply) {
		prompt = buildSimpleReplyPrompt(postData.text, formattedTime);
	} else {
		// 通常の評価の場合は履歴情報を取得してプロンプトに含める
		shouldSaveHistory = true;
		const history = await getExerciseHistory(postData.author, env, kind);
		
		// 投稿日時から継続日数を計算
		const consecutiveDays = calculateConsecutiveDays(
			postData.created_at,
			history.lastTrainingDate,
			history.consecutiveDays
		);
		
		// 計算した継続日数をpostDataに追加（後で保存するため）
		postData.calculatedConsecutiveDays = consecutiveDays;
		
		// 投稿日時から運動記録日を取得（UTC → JSTに変換）
		const postDate = new Date(postData.created_at);
		const jstPostDate = new Date(postDate.getTime() + 9 * 60 * 60 * 1000);
		postData.calculatedExerciseDate = getExerciseDate(jstPostDate);
		const historyContext = buildHistoryContext(history, consecutiveDays);
		if (kind === POST_KIND_WALKINGPAD) {
			// 深夜の自動投稿のため、現在の時間帯ではなく記録日を振り返る形で評価する
			prompt = buildWalkingPadEvaluationPrompt(
				postData.text,
				formatExerciseDateLabel(postData.calculatedExerciseDate),
				postData.walkingPadRecord,
				historyContext
			);
		} else {
			prompt = buildEvaluationPrompt(postData.text, formattedTime, timeOfDay, historyContext);
		}
	}

	// 画像がある場合は画像も含めて送信
	const parts = [{ text: prompt }];
	
	if (!isSimpleReply && postData.images && postData.images.length > 0) {
		try {
			const imagePromises = postData.images.slice(0, 4).map(async (imageUrl) => {
				try {
					const imageResponse = await fetch(imageUrl);
					if (!imageResponse.ok) {
						throw new Error(`Failed to fetch image: ${imageResponse.status}`);
					}
					return await imageResponse.arrayBuffer();
				} catch (error) {
					console.error('Error loading image:', error.message);
					return null;
				}
			});
			
			const imageBuffers = (await Promise.all(imagePromises)).filter(buf => buf !== null);
			
			if (imageBuffers.length > 0) {
				const gridBuffer = await createImageGrid(imageBuffers);
				const base64Image = arrayBufferToBase64(gridBuffer);
				
				parts.push({
					inlineData: {
						mimeType: 'image/jpeg',
						data: base64Image,
					},
				});
			}
		} catch (error) {
			console.error('Error processing images:', error.message);
		}
	}

	let responseText = await generateTextFromGemini(model, parts, env, geminiState, {
		scope: isSimpleReply ? 'simple-reply' : 'post-evaluation',
		postUri: postData.uri,
		hasImages: parts.length > 1,
		modelName,
	});

	// 履歴情報を保存する必要がある場合は、レスポンスをパースして履歴情報を抽出
	// 保存は返信成功後に呼び出し側で行う
	let history = null;
	if (shouldSaveHistory) {
		const parsed = parseAIResponse(responseText);

		// 投稿日時から計算した継続日数と運動記録日を使用
		history = {
			lastTrainingDate: postData.calculatedExerciseDate,
			consecutiveDays: postData.calculatedConsecutiveDays,
			notes: parsed.history?.notes || ''
		};

		responseText = parsed.displayText;
	}

	const maxLength = isSimpleReply ? SIMPLE_REPLY_MAX_LENGTH : BSKY_POST_MAX_LENGTH;
	return {
		text: truncateResponse(responseText, maxLength),
		history,
	};
}

async function generateTextFromGemini(model, parts, env, geminiState, context = {}) {
	const request = Array.isArray(parts)
		? { contents: [{ role: 'user', parts }] }
		: parts;

	try {
		const result = await model.generateContent(request);
		return result.response.text();
	} catch (error) {
		if (isPostSpecificGeminiError(error)) {
			logGeminiError(error, { ...context, action: 'skip-post' });
			throw new GeminiPostError(error);
		}
		await activateGeminiCooldown(env, geminiState, error, context);
		throw new GeminiCooldownError(geminiState.cooldownUntil);
	}
}

// セーフティブロックや不正な入力など、投稿内容に起因して再試行しても成功しないエラーか判定
// レート制限・サーバーエラー・認証/モデル設定エラーなどはクールダウン対象とする
function isPostSpecificGeminiError(error) {
	if (error instanceof GoogleGenerativeAIResponseError) {
		return true;
	}
	if (error?.status !== 400) {
		return false;
	}
	const reasons = Array.isArray(error.errorDetails)
		? error.errorDetails.map((detail) => detail?.reason).filter(Boolean)
		: [];
	const isApiKeyError = reasons.some((reason) => reason.startsWith('API_KEY'))
		|| /API[ _]key/i.test(error.message ?? '');
	return !isApiKeyError;
}

function logGeminiError(error, context = {}) {
	const response = error?.response;
	const firstCandidate = response?.candidates?.[0];
	const details = {
		message: 'Gemini API error',
		error: error instanceof Error ? error.message : String(error),
		status: typeof error?.status === 'number' ? error.status : null,
		statusText: typeof error?.statusText === 'string' ? error.statusText : null,
		errorDetails: error?.errorDetails ?? null,
		promptFeedback: response?.promptFeedback ?? null,
		finishReason: firstCandidate?.finishReason ?? null,
		finishMessage: firstCandidate?.finishMessage ?? null,
		...context,
	};
	console.error(JSON.stringify(details));
}

async function loadGeminiCooldownState(env) {
	try {
		const cooldownValue = await env.EXERCISE_TRAINER_SESSIONS.get(GEMINI_COOLDOWN_KEY);
		if (!cooldownValue) {
			return { cooldownUntil: null };
		}

		const cooldownUntil = new Date(cooldownValue);
		if (Number.isNaN(cooldownUntil.getTime()) || cooldownUntil <= new Date()) {
			return { cooldownUntil: null };
		}

		return { cooldownUntil };
	} catch (error) {
		console.error('Error loading Gemini cooldown:', error.message);
		return { cooldownUntil: null };
	}
}

function assertGeminiAvailable(geminiState, context = {}) {
	if (!geminiState.cooldownUntil || geminiState.cooldownUntil <= new Date()) {
		return;
	}

	console.log(JSON.stringify({
		message: 'Skipping Gemini request during cooldown',
		cooldownUntil: geminiState.cooldownUntil.toISOString(),
		...context,
	}));
	throw new GeminiCooldownError(geminiState.cooldownUntil);
}

function isGeminiCooldownActive(geminiState) {
	return !!geminiState.cooldownUntil && geminiState.cooldownUntil > new Date();
}

async function activateGeminiCooldown(env, geminiState, error, context = {}) {
	const nextCooldownUntil = new Date(Date.now() + GEMINI_COOLDOWN_MS);
	if (!geminiState.cooldownUntil || geminiState.cooldownUntil < nextCooldownUntil) {
		geminiState.cooldownUntil = nextCooldownUntil;
		try {
			await env.EXERCISE_TRAINER_SESSIONS.put(GEMINI_COOLDOWN_KEY, nextCooldownUntil.toISOString());
		} catch (kvError) {
			console.error('Error saving Gemini cooldown:', kvError.message);
		}
	}

	logGeminiError(error, {
		...context,
		action: 'activate-cooldown',
		cooldownUntil: geminiState.cooldownUntil.toISOString(),
	});
}

function truncateResponse(responseText, maxLength) {
	if (responseText.length <= maxLength) {
		return responseText;
	}

	let truncated = responseText.substring(0, maxLength);
	const lastPeriod = truncated.lastIndexOf('。');
	if (lastPeriod !== -1) {
		truncated = truncated.substring(0, lastPeriod + 1);
	}
	return truncated;
}

/**
 * 投稿のembed（View形式）から画像URLを取得
 * 画像のみの投稿と、引用＋画像の投稿（recordWithMedia）の両方に対応する
 * @param {object|undefined} embed 投稿のembed（app.bsky.feed.defs#postView の embed）
 * @returns {string[]} 画像URLの配列
 */
function extractImageUrls(embed) {
	const images = embed?.images ?? embed?.media?.images;
	if (!Array.isArray(images)) {
		return [];
	}
	return images.map((img) => img.thumb ?? img.fullsize).filter(Boolean);
}

function arrayBufferToBase64(buffer) {
	return Buffer.from(buffer).toString('base64');
}

// 画像をリサイズする関数（アスペクト比を維持）
async function resizeImage(imageBuffer, maxWidth = IMAGE_MAX_DIMENSION, maxHeight = IMAGE_MAX_DIMENSION) {
	let inputImage = null;
	let outputImage = null;
	try {
		// バイト配列からPhotonImageを作成
		inputImage = PhotonImage.new_from_byteslice(new Uint8Array(imageBuffer));

		// 元の画像サイズを取得
		const originalWidth = inputImage.get_width();
		const originalHeight = inputImage.get_height();

		// すでに小さい場合はリサイズしない
		if (originalWidth <= maxWidth && originalHeight <= maxHeight) {
			return imageBuffer;
		}
		
		// アスペクト比を維持して新しいサイズを計算
		const aspectRatio = originalWidth / originalHeight;
		let newWidth, newHeight;
		
		if (aspectRatio > maxWidth / maxHeight) {
			newWidth = maxWidth;
			newHeight = Math.round(maxWidth / aspectRatio);
		} else {
			newHeight = maxHeight;
			newWidth = Math.round(maxHeight * aspectRatio);
		}
		
		// リサイズ実行（Nearest: 高速、品質は中程度）
		outputImage = resize(inputImage, newWidth, newHeight, SamplingFilter.Nearest);

		// JPEG形式でエンコード（品質を下げて処理時間短縮）
		const outputBytes = outputImage.get_bytes_jpeg(IMAGE_JPEG_QUALITY);

		return outputBytes.buffer;
	} catch (error) {
		console.error('Image resize failed:', error.message);
		return imageBuffer;
	} finally {
		// 例外時も含めてWASMメモリを解放
		inputImage?.free();
		outputImage?.free();
	}
}

// 複数の画像をグリッド化して1枚にまとめる関数
async function createImageGrid(imageBuffers) {
	const imageCount = imageBuffers.length;

	if (imageCount === 1) {
		return await resizeImage(imageBuffers[0]);
	}

	// 例外時にも解放できるよう、確保したPhotonImageを追跡する
	const photonImages = [];
	const resizedImages = [];
	let gridImage = null;
	try {
		for (const buffer of imageBuffers) {
			photonImages.push(PhotonImage.new_from_byteslice(new Uint8Array(buffer)));
		}

		let cols, rows;
		if (imageCount === 2) {
			cols = 2;
			rows = 1;
		} else if (imageCount === 3 || imageCount === 4) {
			cols = 2;
			rows = 2;
		}
		
		const maxCellWidth = Math.floor(IMAGE_GRID_MAX_DIMENSION / cols);
		const maxCellHeight = Math.floor(IMAGE_GRID_MAX_DIMENSION / rows);
		
		for (let i = 0; i < photonImages.length; i++) {
			const img = photonImages[i];
			const originalWidth = img.get_width();
			const originalHeight = img.get_height();
			
			const aspectRatio = originalWidth / originalHeight;
			let newWidth, newHeight;
			
			if (aspectRatio > maxCellWidth / maxCellHeight) {
				newWidth = maxCellWidth;
				newHeight = Math.round(maxCellWidth / aspectRatio);
			} else {
				newHeight = maxCellHeight;
				newWidth = Math.round(maxCellHeight * aspectRatio);
			}
			
			const resizedImg = resize(img, newWidth, newHeight, SamplingFilter.Nearest);
			resizedImages.push({
				image: resizedImg,
				width: newWidth,
				height: newHeight
			});

			// メモリ使用量を抑えるため元画像は即座に解放する
			img.free();
			photonImages[i] = null;
		}
		
		const gridWidth = maxCellWidth * cols;
		const gridHeight = maxCellHeight * rows;
		
		const canvas = new Uint8Array(gridWidth * gridHeight * 4);
		canvas.fill(255);
		
		let imageIndex = 0;
		for (let row = 0; row < rows; row++) {
			for (let col = 0; col < cols; col++) {
				if (imageIndex >= resizedImages.length) break;
				
				const { image, width, height } = resizedImages[imageIndex];
				const rawPixels = image.get_raw_pixels();
				
				const offsetX = col * maxCellWidth + Math.floor((maxCellWidth - width) / 2);
				const offsetY = row * maxCellHeight + Math.floor((maxCellHeight - height) / 2);
				
				for (let y = 0; y < height; y++) {
					for (let x = 0; x < width; x++) {
						const srcIndex = (y * width + x) * 4;
						const dstIndex = ((offsetY + y) * gridWidth + (offsetX + x)) * 4;
						
						canvas[dstIndex] = rawPixels[srcIndex];
						canvas[dstIndex + 1] = rawPixels[srcIndex + 1];
						canvas[dstIndex + 2] = rawPixels[srcIndex + 2];
						canvas[dstIndex + 3] = rawPixels[srcIndex + 3];
					}
				}
				
				imageIndex++;
			}
		}
		
		gridImage = new PhotonImage(canvas, gridWidth, gridHeight);

		// 品質を下げて処理時間短縮
		const outputBytes = gridImage.get_bytes_jpeg(IMAGE_JPEG_QUALITY);

		return outputBytes.buffer;
	} catch (error) {
		console.error('Grid creation failed:', error.message);
		return imageBuffers[0];
	} finally {
		// 例外時も含めてWASMメモリを解放
		photonImages.forEach((img) => img?.free());
		resizedImages.forEach(({ image }) => image.free());
		gridImage?.free();
	}
}

async function loadProcessedEntries(key, env) {
	try {
		const processedData = await env.EXERCISE_TRAINER_SESSIONS.get(key);
		const parsedEntries = processedData ? JSON.parse(processedData) : [];
		const entries = pruneProcessedEntries(parsedEntries);
		return {
			key,
			entries,
			uris: new Set(entries.map((entry) => entry.uri)),
			dirty: !!processedData && entries.length !== parsedEntries.length,
		};
	} catch (error) {
		console.error('Error loading processed entries:', error.message);
		return {
			key,
			entries: [],
			uris: new Set(),
			dirty: false,
		};
	}
}

function pruneProcessedEntries(entries) {
	if (!Array.isArray(entries)) {
		return [];
	}

	const cutoffTime = Date.now() - PROCESSED_RECORD_RETENTION_MS;
	return entries
		.filter((entry) => entry?.uri && entry?.processedAt && Date.parse(entry.processedAt) > cutoffTime)
		.slice(-PROCESSED_RECORD_LIMIT);
}

function markProcessedEntry(tracker, uri) {
	if (tracker.uris.has(uri)) {
		return;
	}

	tracker.entries.push({
		uri,
		processedAt: new Date().toISOString(),
	});
	tracker.uris.add(uri);

	if (tracker.entries.length > PROCESSED_RECORD_LIMIT) {
		const overflow = tracker.entries.length - PROCESSED_RECORD_LIMIT;
		const removedEntries = tracker.entries.splice(0, overflow);
		for (const entry of removedEntries) {
			tracker.uris.delete(entry.uri);
		}
	}

	tracker.dirty = true;
}

async function saveProcessedEntries(tracker, env) {
	if (!tracker.dirty) {
		return;
	}

	try {
		await env.EXERCISE_TRAINER_SESSIONS.put(tracker.key, JSON.stringify(tracker.entries));
	} catch (error) {
		console.error('Error saving processed entries:', error.message);
	}
}

// 最終評価時刻を更新
async function updateLastEvaluationTime(time, env) {
	try {
		await env.EXERCISE_TRAINER_SESSIONS.put('last_evaluation_time', time);
	} catch (error) {
		console.error('Error updating last evaluation time:', error.message);
	}
}

// 最終評価時刻を取得
async function getLastEvaluationTime(env) {
	try {
		const time = await env.EXERCISE_TRAINER_SESSIONS.get('last_evaluation_time');
		return time ? new Date(time) : null;
	} catch (error) {
		console.error('Error getting last evaluation time:', error);
		return null;
	}
}

// 最終リマインダー送信時刻を更新
async function updateLastReminderTime(time, env) {
	try {
		await env.EXERCISE_TRAINER_SESSIONS.put('last_reminder_time', time);
	} catch (error) {
		console.error('Error updating last reminder time:', error.message);
	}
}

// 最終リマインダー送信時刻を取得
async function getLastReminderTime(env) {
	try {
		const time = await env.EXERCISE_TRAINER_SESSIONS.get('last_reminder_time');
		return time ? new Date(time) : null;
	} catch (error) {
		console.error('Error getting last reminder time:', error);
		return null;
	}
}

// リマインダーが必要かチェックして送信
async function checkAndSendReminder(env, bsky, geminiState) {
	try {
		const now = new Date();
		const lastEvaluationTime = await getLastEvaluationTime(env);
		const lastReminderTime = await getLastReminderTime(env);
		
		if (!lastEvaluationTime) {
			return;
		}
		
		const hoursSinceEvaluation = (now - lastEvaluationTime) / (1000 * 60 * 60);
		
		const initialHours = parseFloat(env.REMINDER_INITIAL_HOURS) || 72;
		if (hoursSinceEvaluation < initialHours) {
			return;
		}
		
		if (lastReminderTime) {
			const hoursSinceReminder = (now - lastReminderTime) / (1000 * 60 * 60);
			
			const intervalHours = parseFloat(env.REMINDER_INTERVAL_HOURS) || 24;
			if (hoursSinceReminder < intervalHours) {
				return;
			}
		}

		assertGeminiAvailable(geminiState, { scope: 'reminder' });
		
		const profile = await bsky.getProfile(env.CHECK_BSKY_DID);
		const mention = `@${profile.data.handle} `;

		// メンション分を差し引いて投稿の文字数制限に収める
		const reminderText = await generateReminderMessage(
			env,
			hoursSinceEvaluation,
			geminiState,
			BSKY_POST_MAX_LENGTH - mention.length
		);
		if (!reminderText) {
			return;
		}

		await bsky.postText(mention + reminderText);
		
		await updateLastReminderTime(now.toISOString(), env);
	} catch (error) {
		if (error instanceof GeminiCooldownError) {
			return;
		}
		console.error('Error checking and sending reminder:', error.message);
	}
}

// リマインダーメッセージを生成
async function generateReminderMessage(env, hoursSinceEvaluation, geminiState, maxLength) {
	assertGeminiAvailable(geminiState, { scope: 'reminder' });

	const genAI = new GoogleGenerativeAI(env.GOOGLE_API_KEY);
	const modelName = env.GEMINI_MODEL || 'gemini-2.5-flash';
	
	let model;
	try {
		model = genAI.getGenerativeModel({ model: modelName });
	} catch (error) {
		await activateGeminiCooldown(env, geminiState, error, {
			scope: 'get-generative-model',
			modelName,
			requestType: 'reminder',
		});
		throw new GeminiCooldownError(geminiState.cooldownUntil);
	}

	// 日本時間を取得して時間帯を判定
	const jstDate = getJSTDate();
	const timeOfDay = getTimeOfDay(jstDate);
	const formattedTime = jstDate.toLocaleString('ja-JP', { hour12: false });
	const daysSince = Math.floor(hoursSinceEvaluation / 24);

	const prompt = buildReminderPrompt(daysSince, formattedTime, timeOfDay);

	const responseText = await generateTextFromGemini(model, prompt, env, geminiState, {
		scope: 'reminder',
		modelName,
		daysSince,
	});
	return truncateResponse(responseText, maxLength);
}

// Botへの通知（メンション/リプライ）を処理
async function handleNotifications(env, bsky, geminiState, processedPosts, processedNotifications) {
	try {
		assertGeminiAvailable(geminiState, { scope: 'notifications' });

		// 通知取得も制限を削減
		const notifications = await bsky.getNotifications({ limit: 20 });
		
		if (!notifications || !notifications.data || !notifications.data.notifications || !Array.isArray(notifications.data.notifications)) {
			return;
		}
		
		// 24時間以内の通知のみ処理するための基準時刻を計算
		const now = new Date();
		const twentyFourHoursAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);

		for (const notification of notifications.data.notifications) {
			// mention または reply のみ処理
			if (notification.reason !== 'mention' && notification.reason !== 'reply') {
				continue;
			}
			
			// CHECK_BSKY_DIDからの通知のみ処理
			if (notification.author.did !== env.CHECK_BSKY_DID) {
				continue;
			}
			
			// 24時間以内のメンションのみ処理
			if (notification.indexedAt) {
				const notificationTime = new Date(notification.indexedAt);
				if (notificationTime < twentyFourHoursAgo) {
					continue;
				}
			}
			
			// 既に処理済みの通知はスキップ（ハッシュタグ投稿として返信済みのものも含む）
			if (processedNotifications.uris.has(notification.uri) || processedPosts.uris.has(notification.uri)) {
				continue;
			}

			try {
				// スレッド情報を取得してroot参照を正しく設定し、会話の文脈を判断
				let rootUri = null;
				let rootCid = null;
				let isReplyToBot = false;
				let images = [];

				const threadInfo = await bsky.getPostThread(notification.uri);
				if (threadInfo && threadInfo.data && threadInfo.data.thread) {
					const thread = threadInfo.data.thread;

					// notification.record は生のレコードで画像URLを持たないため、View形式のembedから取得する
					images = extractImageUrls(thread.post?.embed);

					// スレッドのrootを取得
					if (thread.post && thread.post.record && thread.post.record.reply) {
						// この投稿自体がリプライの場合、rootを使用
						rootUri = thread.post.record.reply.root.uri;
						rootCid = thread.post.record.reply.root.cid;
						
						// リプライ先（parent）の投稿者を確認
						if (thread.parent && thread.parent.post && thread.parent.post.author) {
							const parentAuthorDid = thread.parent.post.author.did;
							const botDid = bsky.agent.session?.did;
							
							// リプライ先がボット自身の投稿なら会話の続き
							if (botDid && parentAuthorDid === botDid) {
								isReplyToBot = true;
							}
						}
					}
				}
				
				// 投稿データを準備
				const postData = {
					text: notification.record.text,
					created_at: notification.record.createdAt,
					author: notification.author.did,
					uri: notification.uri,
					images,
				};

				let result;
				try {
					// ボットへのリプライ（会話の続き）なら簡単な返答、初回のメンションなら通常の評価
					result = await analyzeWithGemini(postData, env, geminiState, { isSimpleReply: isReplyToBot });
				} catch (error) {
					if (error instanceof GeminiCooldownError) {
						break;
					}
					if (error instanceof GeminiPostError) {
						// 再試行しても成功しないため処理済みとして諦める
						markProcessedEntry(processedNotifications, notification.uri);
					}
					throw error;
				}

				await bsky.postReply(result.text, notification.uri, notification.cid, rootUri, rootCid);

				// 返信に成功してから履歴を保存する
				await saveExerciseHistory(postData.author, result.history, env);

				// 処理完了後、KVに記録
				markProcessedEntry(processedNotifications, notification.uri);

			} catch (error) {
				console.error('Error processing notification:', error);
			}
		}
		
		await saveProcessedEntries(processedNotifications, env);
	} catch (error) {
		if (error instanceof GeminiCooldownError) {
			return;
		}
		console.error('Error handling notifications:', error.message);
	}
}

// ユーザーの運動履歴を取得
async function getExerciseHistory(did, env, kind = POST_KIND_TRAINING) {
	try {
		const key = `${HISTORY_KEY_PREFIXES[kind]}${did}`;
		const historyData = await env.EXERCISE_TRAINER_SESSIONS.get(key);
		
		if (historyData) {
			return JSON.parse(historyData);
		}
		
		// 履歴がない場合は空のオブジェクトを返す
		return {
			lastTrainingDate: null,
			consecutiveDays: 0,
			notes: ''
		};
	} catch (error) {
		console.error('Error getting exercise history:', error.message);
		return {
			lastTrainingDate: null,
			consecutiveDays: 0,
			notes: ''
		};
	}
}

async function saveExerciseHistory(did, history, env, kind = POST_KIND_TRAINING) {
	// 簡単な返答など、保存すべき履歴がない場合は何もしない
	if (!history) {
		return;
	}
	try {
		const key = `${HISTORY_KEY_PREFIXES[kind]}${did}`;
		await env.EXERCISE_TRAINER_SESSIONS.put(key, JSON.stringify(history));
	} catch (error) {
		console.error('Error saving exercise history:', error.message);
	}
}

// AI応答から履歴情報を抽出
function parseAIResponse(responseText) {
	const parts = responseText.split('---');
	
	if (parts.length < 2) {
		// 履歴情報がない場合はそのまま返す
		return {
			displayText: responseText.trim(),
			history: null
		};
	}
	
	const displayText = parts[0].trim();
	const historyText = parts.slice(1).join('---').trim();
	
	// 履歴情報をパース（その他の観察事項のみ）
	const history = {
		notes: ''
	};
	
	const lines = historyText.split('\n');
	for (const line of lines) {
		const trimmedLine = line.trim();
		
		// その他の観察事項を抽出
		const notesMatch = trimmedLine.match(/その他[：:]\s*(.+)/);
		if (notesMatch) {
			history.notes = notesMatch[1].trim();
		}
	}
	
	return {
		displayText,
		history
	};
}
