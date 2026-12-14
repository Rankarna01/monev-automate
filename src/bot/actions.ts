import { InlineKeyboard, type Bot, type Context } from 'grammy';
import { getGeminiCredentials } from '../ai/config.js';
import { summarizeMediaWithGemini } from '../ai/summarize.js';
import type { AppConfig } from '../config.js';
import type { ReportRepo, UserRecord } from '../db/repo.js';
import { formatStatusLabel } from '../db/stateMachine.js';
import { getUserGitHubCredentials, validateGitHubToken } from '../github/auth.js';
import {
  listAccessibleRepos,
  parseRepoFullName,
  verifyUserRepoMembership,
} from '../github/commits.js';
import type { SchedulerService } from '../scheduler/cron.js';
import { formatScheduleDays } from '../scheduler/scheduleParser.js';
import type { Logger } from '../utils/logger.js';
import { getTodayWibDate } from '../utils/time.js';
import {
  buildDraftKeyboard,
  buildDraftMessage,
  buildReminderKeyboard,
  buildReminderMessage,
  buildTutorialMessage,
} from './messages.js';
import { buildRepoSelectionKeyboard, setCachedRepos } from './repoKeyboard.js';

export interface BotActionDeps {
  config: AppConfig;
  logger: Logger;
  repo: ReportRepo;
  getScheduler: () => SchedulerService;
}

/**
 * Memastikan pengirim terdaftar/diperbarui di tabel `users` dan mengembalikan UserRecord-nya.
 */
export async function resolveCurrentUser(
  ctx: Context,
  repo: ReportRepo,
): Promise<UserRecord | null> {
  const chatId = ctx.chat?.id;
  if (!chatId || !ctx.from) return null;

  const fullName = [ctx.from.first_name, ctx.from.last_name]
    .filter(Boolean)
    .join(' ')
    .trim();
  const displayName = fullName || ctx.from.username || `User ${chatId}`;

  const { user } = await repo.upsertUser({
    telegramChatId: chatId,
    displayName,
    telegramUsername: ctx.from.username ?? null,
  });

  return user;
}

/**
 * Menampilkan status laporan hari ini, identitas user, koneksi GitHub, & sisa kuota AI.
 */
export async function handleStatusAction(
  ctx: Context,
  deps: BotActionDeps,
  user: UserRecord,
): Promise<void> {
  const today = getTodayWibDate();
  const report = await deps.repo.getTodayReport(user.id, today);
  const creds = getUserGitHubCredentials(deps.config, user);
  const gemini = await getGeminiCredentials(deps.config, deps.repo);
  const quota = await deps.repo.getAiQuotaStatus(
    user.id,
    today,
    deps.config.AI_DAILY_LIMIT,
  );

  const statusText = report
    ? formatStatusLabel(report.status)
    : 'Belum ada aktivitas hari ini';

  const lines = [
    '📊 *Status Akun & Laporan*',
    `• Nama: *${user.display_name}* (ID: \`${user.telegram_chat_id}\`)`,
    `• Tanggal (WIB): \`${today}\``,
    `• Status laporan: *${statusText}*`,
    `• Jadwal: *${user.schedule_time} WIB* (${formatScheduleDays(user.schedule_days)})`,
    `• GitHub: ${creds ? `✅ Terhubung (\`${creds.username || 'token aktif'}\`)` : '⚪ Opsional — belum ditautkan (`/github`)'}`,
    `• Repo whitelist: *${user.whitelisted_repos.length} repo*`,
    `• Gemini AI Global: ${gemini ? `✅ Siap (\`${gemini.model}\`)` : '❌ Belum diatur admin'}`,
    `• Sisa kuota AI hari ini: *${quota.remaining}/${quota.limit}* (terpakai ${quota.used})`,
  ];

  if (report?.error) {
    lines.push(`• Error terakhir: \`${report.error}\``);
  }

  await ctx.reply(lines.join('\n'), { parse_mode: 'Markdown' });
}

/**
 * Menampilkan 7 riwayat laporan terakhir milik user.
 */
export async function handleRiwayatAction(
  ctx: Context,
  deps: BotActionDeps,
  user: UserRecord,
): Promise<void> {
  const reports = await deps.repo.getRecentReports(user.id, 7);

  if (reports.length === 0) {
    await ctx.reply('🗂️ Belum ada riwayat laporan tersimpan di akunmu.');
    return;
  }

  const rows = reports.map(
    (r) => `• \`${r.date}\` — ${formatStatusLabel(r.status)}`,
  );

  await ctx.reply(['🗂️ *7 Laporan Terakhir*', '', ...rows].join('\n'), {
    parse_mode: 'Markdown',
  });
}

/**
 * Mengirim tombol pengingat harian (/tes atau menu Buat Laporan).
 */
export async function handleTesAction(
  ctx: Context,
  deps: BotActionDeps,
  user: UserRecord,
): Promise<void> {
  const today = getTodayWibDate();
  const existing = await deps.repo.getTodayReport(user.id, today);

  if (existing?.status === 'terkirim') {
    await ctx.reply(
      `ℹ️ Laporan tanggal \`${today}\` sudah berstatus *${formatStatusLabel(existing.status)}*.`,
      { parse_mode: 'Markdown' },
    );
    return;
  }

  if (existing && existing.status !== 'menunggu_trigger') {
    await deps.repo.resetNonSubmittedReport(user.id, today);
  }

  const sent = await ctx.reply(buildReminderMessage(today), {
    parse_mode: 'Markdown',
    reply_markup: buildReminderKeyboard(),
  });

  await deps.repo.createOrGetTodayReport(user.id, today, sent.message_id);
}

/**
 * Memasuki mode tulis catatan kegiatan harian manual untuk dikembangkan AI.
 */
export async function handleManualNotesPromptAction(
  ctx: Context,
  deps: BotActionDeps,
  user: UserRecord,
): Promise<void> {
  const today = getTodayWibDate();
  const quota = await deps.repo.getAiQuotaStatus(
    user.id,
    today,
    deps.config.AI_DAILY_LIMIT,
  );

  if (quota.remaining <= 0) {
    await ctx.reply(
      `⚠️ *Kuota AI harian kamu (${quota.used}/${quota.limit}) sudah habis.*\nKuota akan reset otomatis besok pukul 00:00 WIB.`,
      { parse_mode: 'Markdown' },
    );
    return;
  }

  const existing = await deps.repo.getTodayReport(user.id, today);
  if (existing?.status === 'terkirim') {
    await ctx.reply(
      `ℹ️ Laporan tanggal \`${today}\` sudah berstatus *${formatStatusLabel(existing.status)}*.`,
      { parse_mode: 'Markdown' },
    );
    return;
  }

  if (existing && existing.status !== 'menunggu_trigger') {
    await deps.repo.resetNonSubmittedReport(user.id, today);
  }

  await deps.repo.createOrGetTodayReport(user.id, today, undefined, 'manual_ai');
  await deps.repo.updateStatus(user.id, today, 'menunggu_catatan', {
    sourceMode: 'manual_ai',
  });

  await ctx.reply(
    [
      '✍️ *Mode Catatan Kegiatan AI*',
      `Sisa kuota AI hari ini: *${quota.remaining}/${quota.limit}*`,
      '',
      'Silakan ketik dan kirim poin-poin kegiatanmu hari ini (contoh: _"rapat koordinasi tim, memperbaiki tampilan form login, dan melakukan pengujian fitur ekspor data"_).',
      '',
      'AI akan mengembangkannya menjadi 3 kolom format baku Monev (≥ 100 karakter).',
    ].join('\n'),
    { parse_mode: 'Markdown' },
  );
}

/**
 * Menampilkan status akun GitHub milik user dan cara menghubungkan.
 */
export async function handleGitHubStatusAction(
  ctx: Context,
  deps: BotActionDeps,
  user: UserRecord,
): Promise<void> {
  const creds = getUserGitHubCredentials(deps.config, user);
  if (creds) {
    try {
      const info = await validateGitHubToken(creds.token);
      await ctx.reply(
        [
          '🐙 *Status Akun GitHub*',
          '• Status: ✅ *Terhubung*',
          `• Username: \`${info.login}\`${info.name ? ` (${info.name})` : ''}`,
          '',
          'Gunakan `/repo` untuk memilih repository whitelist.',
          'Gunakan `/github logout` untuk memutus koneksi.',
        ].join('\n'),
        { parse_mode: 'Markdown' },
      );
      return;
    } catch {
      await ctx.reply(
        '⚠️ Token GitHub tersimpan tapi sudah tidak valid. Hubungkan ulang via `/github login` atau `/github token <PAT>`.',
        { parse_mode: 'Markdown' },
      );
      return;
    }
  }

  await ctx.reply(
    [
      '🐙 *Akun GitHub belum ditautkan (Opsional)*',
      '',
      'Jika ingin menarik commit otomatis:',
      '1. *Login via Browser (OAuth Device Flow — bisa pakai akun Google GitHub):*',
      '   Kirim `/github login`',
      '2. *Pakai Fine-grained PAT (Read-only Contents & Metadata):*',
      '   • Buat token di: https://github.com/settings/personal-access-tokens/new',
      '   • Lalu kirim: `/github token <PAT_KAMU>`',
      '',
      '💡 *Tidak punya / tidak pakai GitHub?* Kamu tetap bisa klik *✍️ Catatan AI* untuk membuat laporan dari poin kegiatan.',
    ].join('\n'),
    { parse_mode: 'Markdown' },
  );
}

/**
 * Menampilkan keyboard interaktif pemilih repository GitHub milik user.
 */
export async function handleRepoListAction(
  ctx: Context,
  deps: BotActionDeps,
  user: UserRecord,
): Promise<void> {
  const creds = getUserGitHubCredentials(deps.config, user);
  if (!creds) {
    await ctx.reply(
      '❌ Akun GitHub belum terhubung. Kirim `/github` terlebih dahulu (atau pakai *✍️ Catatan AI* tanpa GitHub).',
      { parse_mode: 'Markdown' },
    );
    return;
  }

  try {
    const accessible = await listAccessibleRepos(creds.token);
    if (accessible.length === 0) {
      await ctx.reply(
        'ℹ️ Tidak ada repository milik pribadi yang tampil dari token ini.\nJika kamu di-invite ke repo tim, klik tombol di bawah untuk menambahkannya lewat link:',
        {
          reply_markup: new InlineKeyboard().text(
            '🔗 Tambah Repo via Link',
            'repo_add_link',
          ),
        },
      );
      return;
    }

    setCachedRepos(user.telegram_chat_id, accessible);
    const { keyboard, totalPages, currentPage } = buildRepoSelectionKeyboard(
      accessible,
      user.whitelisted_repos,
      0,
    );

    await ctx.reply(
      `📚 *Pilih Repository Whitelist* (Halaman ${currentPage + 1}/${totalPages})\nAktif saat ini: *${user.whitelisted_repos.length} repo*\n\nKlik tombol untuk mengaktifkan/menonaktifkan:`,
      {
        parse_mode: 'Markdown',
        reply_markup: keyboard,
      },
    );
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    await ctx.reply(`❌ Gagal mengambil daftar repo GitHub: ${msg}`);
  }
}

/**
 * Menampilkan status Gemini AI Global dan sisa kuota harian user.
 */
export async function handleGeminiStatusAction(
  ctx: Context,
  deps: BotActionDeps,
  user: UserRecord,
): Promise<void> {
  const today = getTodayWibDate();
  const gemini = await getGeminiCredentials(deps.config, deps.repo);
  const quota = await deps.repo.getAiQuotaStatus(
    user.id,
    today,
    deps.config.AI_DAILY_LIMIT,
  );

  await ctx.reply(
    [
      '🧠 *Status Gemini AI & Kuota Harian*',
      `• Layanan AI Global: ${gemini ? `✅ *Aktif* (\`${gemini.model}\`)` : '❌ Belum diatur admin'}`,
      `• Kuota harian kamu: *${quota.remaining}/${quota.limit} tersisa* (terpakai ${quota.used})`,
      '• Reset kuota: Setiap hari pukul *00:00 WIB*',
    ].join('\n'),
    { parse_mode: 'Markdown' },
  );
}

/**
 * Menampilkan panduan lengkap penggunaan bot.
 */
export async function handleTutorialAction(
  ctx: Context,
  user: UserRecord,
): Promise<void> {
  await ctx.reply(buildTutorialMessage(user), { parse_mode: 'Markdown' });
}

export interface MediaReference {
  fileId: string;
  mimeType: string;
  caption?: string;
}

export function encodeMediaRef(ref: MediaReference): string {
  return JSON.stringify(ref);
}

export function decodeMediaRef(raw: string | null): MediaReference | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<MediaReference>;
    if (parsed.fileId && parsed.mimeType) {
      return {
        fileId: parsed.fileId,
        mimeType: parsed.mimeType,
        caption: parsed.caption,
      };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Memasuki mode input Foto atau Voice Note agar sistem tahu metode yang dipilih user.
 */
export async function handleMediaModePromptAction(
  ctx: Context,
  deps: BotActionDeps,
  user: UserRecord,
  mode: 'photo_ai' | 'voice_ai',
): Promise<void> {
  const today = getTodayWibDate();
  const quota = await deps.repo.getAiQuotaStatus(
    user.id,
    today,
    deps.config.AI_DAILY_LIMIT,
  );

  if (quota.remaining <= 0) {
    await ctx.reply(
      `⚠️ *Kuota AI harian kamu (${quota.used}/${quota.limit}) sudah habis.*\nKuota akan reset otomatis besok pukul 00:00 WIB.`,
      { parse_mode: 'Markdown' },
    );
    return;
  }

  const existing = await deps.repo.getTodayReport(user.id, today);
  if (existing?.status === 'terkirim') {
    await ctx.reply(
      `ℹ️ Laporan tanggal \`${today}\` sudah berstatus *${formatStatusLabel(existing.status)}*.`,
      { parse_mode: 'Markdown' },
    );
    return;
  }

  if (existing && existing.status !== 'menunggu_trigger') {
    await deps.repo.resetNonSubmittedReport(user.id, today);
  }

  const nextStatus = mode === 'photo_ai' ? 'menunggu_foto' : 'menunggu_voice';
  await deps.repo.createOrGetTodayReport(user.id, today, undefined, mode);
  await deps.repo.updateStatus(user.id, today, nextStatus, {
    sourceMode: mode,
  });

  if (mode === 'photo_ai') {
    await ctx.reply(
      [
        '📷 *Mode Laporan dari Foto Aktif*',
        `Sisa kuota AI hari ini: *${quota.remaining}/${quota.limit}*`,
        '',
        'Silakan kirim **foto kegiatan / screenshot pekerjaan / dokumen** (boleh tambah caption penjelasan).',
        'AI akan menganalisis foto tersebut menjadi 3 kolom baku Monev.',
      ].join('\n'),
      { parse_mode: 'Markdown' },
    );
  } else {
    await ctx.reply(
      [
        '🎤 *Mode Laporan dari Voice Note Aktif*',
        `Sisa kuota AI hari ini: *${quota.remaining}/${quota.limit}*`,
        '',
        'Silakan rekam dan kirim **Voice Note (pesan suara)** yang menceritakan kegiatan kerjamu hari ini.',
        'AI akan mendengarkan dan menyusunnya menjadi 3 kolom baku Monev.',
      ].join('\n'),
      { parse_mode: 'Markdown' },
    );
  }
}

/**
 * Mengunduh file media dari Telegram Bot API dan mengonversinya menjadi Base64.
 */
async function downloadTelegramFileBase64(
  bot: Bot | Context['api'],
  botToken: string,
  fileId: string,
): Promise<string> {
  const api = 'api' in bot ? bot.api : bot;
  const file = await api.getFile(fileId);
  if (!file.file_path) {
    throw new Error('Path file Telegram tidak tersedia.');
  }

  const url = `https://api.telegram.org/file/bot${botToken}/${file.file_path}`;
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Gagal mengunduh file dari Telegram (HTTP ${res.status})`);
  }

  const buffer = Buffer.from(await res.arrayBuffer());
  return buffer.toString('base64');
}

/**
 * Memproses file foto atau voice note menjadi draf laporan Monev via Gemini Multimodal.
 */
export async function processMediaToDraft(
  ctx: Context,
  deps: BotActionDeps,
  user: UserRecord,
  mode: 'photo_ai' | 'voice_ai',
  media: MediaReference,
): Promise<void> {
  const today = getTodayWibDate();
  const gemini = await getGeminiCredentials(deps.config, deps.repo);
  if (!gemini) {
    await ctx.reply('❌ Layanan Gemini AI global belum diatur oleh admin.');
    return;
  }

  const preQuota = await deps.repo.getAiQuotaStatus(
    user.id,
    today,
    deps.config.AI_DAILY_LIMIT,
  );
  if (preQuota.remaining <= 0) {
    await ctx.reply(
      `⚠️ *Kuota AI harian kamu (${preQuota.used}/${preQuota.limit}) sudah habis.*\nKuota akan reset otomatis besok pukul 00:00 WIB.`,
      { parse_mode: 'Markdown' },
    );
    return;
  }

  const encodedRef = encodeMediaRef(media);
  await deps.repo.updateStatus(user.id, today, 'mengambil_data', {
    sourceMode: mode,
    manualNotes: encodedRef,
  });

  await ctx.reply(
    mode === 'photo_ai'
      ? '🔄 *Menganalisis foto kegiatan dengan Gemini AI...*'
      : '🔄 *Mendengarkan & merangkum voice note dengan Gemini AI...*',
    { parse_mode: 'Markdown' },
  );

  const base64Data = await downloadTelegramFileBase64(
    ctx.api,
    deps.config.TELEGRAM_BOT_TOKEN,
    media.fileId,
  );

  const draft = await summarizeMediaWithGemini({
    apiKey: gemini.apiKey,
    model: gemini.model,
    date: today,
    mode,
    mimeType: media.mimeType,
    base64Data,
    caption: media.caption,
  });

  const quota = await deps.repo.consumeAiQuota(
    user.id,
    today,
    deps.config.AI_DAILY_LIMIT,
  );

  const sent = await ctx.reply(buildDraftMessage(today, draft, quota), {
    parse_mode: 'Markdown',
    reply_markup: buildDraftKeyboard(),
  });

  await deps.repo.saveDraft(user.id, today, {
    sourceMode: mode,
    manualNotes: encodedRef,
    ...draft,
    telegramMessageId: sent.message_id,
  });
}

export function getPendingRepoLinkKey(userId: number): string {
  return `pending_repo_link:${userId}`;
}

/**
 * Memvalidasi link/nama repo GitHub, mengecek keamanan apakah akun GitHub user
 * benar-benar tergabung di repo tersebut, lalu menambahkannya ke whitelist.
 */
export async function handleAddRepoByLinkInput(
  ctx: Context,
  deps: BotActionDeps,
  user: UserRecord,
  rawInput: string,
): Promise<void> {
  const creds = getUserGitHubCredentials(deps.config, user);
  if (!creds) {
    await ctx.reply(
      '❌ Akun GitHub belum terhubung. Kirim `/github` terlebih dahulu.',
      { parse_mode: 'Markdown' },
    );
    return;
  }

  let parsed: { owner: string; repo: string };
  try {
    parsed = parseRepoFullName(rawInput);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    await ctx.reply(`❌ ${msg}`);
    return;
  }

  await ctx.reply(
    `🔒 *Memverifikasi keanggotaan akun \`${creds.username}\` pada \`${parsed.owner}/${parsed.repo}\`...*`,
    { parse_mode: 'Markdown' },
  );

  try {
    const check = await verifyUserRepoMembership({
      token: creds.token,
      username: creds.username,
      owner: parsed.owner,
      repo: parsed.repo,
    });

    if (!check.allowed) {
      await ctx.reply(
        `🚫 *Verifikasi Keamanan Ditolak*\n${check.reason}`,
        { parse_mode: 'Markdown' },
      );
      return;
    }

    const updated = await deps.repo.updateUserRepos(user.id, [
      ...user.whitelisted_repos,
      check.fullName,
    ]);

    await ctx.reply(
      [
        '✅ *Repositori Terverifikasi & Ditambahkan!*',
        `• Repo: \`${check.fullName}\``,
        `• Status akses: *${check.roleReason}*`,
        `• Total whitelist aktif: *${updated.whitelisted_repos.length} repo*`,
      ].join('\n'),
      { parse_mode: 'Markdown' },
    );
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    await ctx.reply(`❌ Gagal memverifikasi repo: ${msg}`);
  }
}
