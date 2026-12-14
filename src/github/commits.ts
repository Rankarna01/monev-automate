import { Octokit } from '@octokit/rest';

export interface AccessibleRepo {
  fullName: string;
  isPrivate: boolean;
}

export interface CommitSummaryItem {
  repo: string;
  sha: string;
  message: string;
  committedAt: string;
  files: string[];
}

export interface FetchCommitsResult {
  commits: CommitSummaryItem[];
  perRepoCount: Record<string, number>;
}

/**
 * Menghitung rentang waktu ISO satu hari penuh dalam zona WIB (GMT+7).
 */
export function getWibDayRange(dateStr: string): { since: string; until: string } {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    throw new Error(`Format tanggal tidak valid: "${dateStr}"`);
  }
  return {
    since: `${dateStr}T00:00:00+07:00`,
    until: `${dateStr}T23:59:59+07:00`,
  };
}

/**
 * Mem-parsing input repo berupa "owner/name" atau URL GitHub
 * (contoh: https://github.com/owner/repo, https://github.com/owner/repo.git, github.com/owner/repo/tree/main).
 */
export function parseRepoFullName(input: string): { owner: string; repo: string } {
  let cleaned = input.trim();

  // Tangani format URL GitHub
  const urlMatch = /^(?:https?:\/\/)?(?:www\.)?github\.com\/([^/\s]+)\/([^/\s?#]+)/i.exec(
    cleaned,
  );
  if (urlMatch) {
    const owner = urlMatch[1];
    const repo = urlMatch[2].replace(/\.git$/i, '');
    if (owner && repo) {
      return { owner, repo };
    }
  }

  cleaned = cleaned.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');
  const parts = cleaned.split('/');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Error(
      `Format repo tidak valid: "${input}". Kirim link GitHub (https://github.com/owner/repo) atau format owner/nama.`,
    );
  }
  return { owner: parts[0], repo: parts[1] };
}

export interface RepoMembershipResult {
  allowed: boolean;
  fullName: string;
  roleReason?: string;
  reason?: string;
}

/**
 * Verifikasi keamanan: mengecek apakah akun GitHub pengguna saat ini benar-benar
 * pemilik, kolaborator/anggota tim yang di-invite, atau kontributor di repo tersebut.
 */
export async function verifyUserRepoMembership(options: {
  token: string;
  username: string;
  owner: string;
  repo: string;
}): Promise<RepoMembershipResult> {
  const octokit = new Octokit({ auth: options.token });
  const targetFullName = `${options.owner}/${options.repo}`;
  const lowerUser = options.username.trim().toLowerCase();

  try {
    const { data: repoData } = await octokit.repos.get({
      owner: options.owner,
      repo: options.repo,
    });

    const canonicalName = repoData.full_name || targetFullName;

    // 1. Pemilik langsung
    if (repoData.owner?.login?.toLowerCase() === lowerUser) {
      return { allowed: true, fullName: canonicalName, roleReason: 'pemilik repo' };
    }

    // 2. Repo private yang bisa diakses token -> pasti di-invite / anggota org
    if (repoData.private) {
      return {
        allowed: true,
        fullName: canonicalName,
        roleReason: 'anggota / kolaborator repo private',
      };
    }

    // 3. Hak akses tim pada repo public (push/admin/maintain/triage)
    const perms = repoData.permissions;
    if (perms?.admin || perms?.maintain || perms?.push || perms?.triage) {
      return {
        allowed: true,
        fullName: canonicalName,
        roleReason: 'kolaborator / anggota tim',
      };
    }

    // 4. Cek eksplisit API collaborator
    if (lowerUser) {
      try {
        const collabRes = await octokit.repos.checkCollaborator({
          owner: options.owner,
          repo: options.repo,
          username: options.username,
        });
        if (collabRes.status === 204) {
          return {
            allowed: true,
            fullName: canonicalName,
            roleReason: 'kolaborator terdaftar',
          };
        }
      } catch {
        // 403/404 berarti tidak punya izin lihat daftar collaborator atau bukan collaborator -> lanjut cek kontributor
      }

      // 5. Cek apakah akun pernah memiliki commit di repo tersebut
      try {
        const { data: authoredCommits } = await octokit.repos.listCommits({
          owner: options.owner,
          repo: options.repo,
          author: options.username,
          per_page: 1,
        });
        if (authoredCommits.length > 0) {
          return {
            allowed: true,
            fullName: canonicalName,
            roleReason: 'kontributor commit',
          };
        }
      } catch {
        // Abaikan jika gagal cek commit
      }
    }

    return {
      allowed: false,
      fullName: canonicalName,
      reason: `Akun GitHub \`${options.username}\` tidak terdeteksi sebagai pemilik, kolaborator tim, maupun kontributor pada \`${canonicalName}\`.`,
    };
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'status' in error) {
      const status = (error as { status?: number }).status;
      if (status === 404) {
        return {
          allowed: false,
          fullName: targetFullName,
          reason: `Repositori \`${targetFullName}\` tidak ditemukan atau token GitHub-mu belum memiliki izin akses ke repo tersebut.`,
        };
      }
      if (status === 401 || status === 403) {
        return {
          allowed: false,
          fullName: targetFullName,
          reason: `Token GitHub tidak memiliki izin untuk mengakses \`${targetFullName}\`. Pastikan undangan kolaborator sudah diterima dan izin token mencakup repo tersebut.`,
        };
      }
    }
    throw mapGitHubError(error, targetFullName);
  }
}

/**
 * Mengambil daftar repository yang dapat diakses oleh token GitHub pengguna.
 */
export async function listAccessibleRepos(token: string): Promise<AccessibleRepo[]> {
  const octokit = new Octokit({ auth: token });
  const { data } = await octokit.repos.listForAuthenticatedUser({
    sort: 'updated',
    direction: 'desc',
    per_page: 100,
    affiliation: 'owner,collaborator,organization_member',
  });

  return data.map((item) => ({
    fullName: item.full_name,
    isPrivate: item.private,
  }));
}

/**
 * Mengurutkan daftar commit lintas repo secara kronologis (terlama ke terbaru).
 */
export function sortCommitsChronologically(
  commits: CommitSummaryItem[],
): CommitSummaryItem[] {
  return [...commits].sort(
    (a, b) => new Date(a.committedAt).getTime() - new Date(b.committedAt).getTime(),
  );
}

function mapGitHubError(error: unknown, repoFullName?: string): Error {
  if (typeof error === 'object' && error !== null && 'status' in error) {
    const status = (error as { status?: number }).status;
    if (status === 401) {
      return new Error('Token GitHub tidak valid atau sudah kedaluwarsa. Login ulang via /github.');
    }
    if (status === 403 || status === 429) {
      return new Error('Akses GitHub ditolak atau terkena rate limit. Coba lagi beberapa saat.');
    }
    if (status === 404 && repoFullName) {
      return new Error(`Repo "${repoFullName}" tidak ditemukan atau tidak punya izin akses.`);
    }
  }
  return error instanceof Error ? error : new Error(String(error));
}

/**
 * Mengambil commit hari ini (WIB) dari seluruh repo whitelist,
 * memfilter author, dan hanya mengambil pesan commit + daftar nama file (tanpa diff).
 */
export async function fetchTodayCommits(options: {
  token: string;
  username: string;
  repos: string[];
  date: string;
}): Promise<FetchCommitsResult> {
  if (options.repos.length === 0) {
    throw new Error('Daftar repo whitelist masih kosong. Pilih repo dulu lewat /repo.');
  }

  const octokit = new Octokit({ auth: options.token });
  const { since, until } = getWibDayRange(options.date);
  const allCommits: CommitSummaryItem[] = [];
  const perRepoCount: Record<string, number> = {};

  for (const fullName of options.repos) {
    const { owner, repo } = parseRepoFullName(fullName);
    try {
      const { data: commitList } = await octokit.repos.listCommits({
        owner,
        repo,
        since,
        until,
        ...(options.username ? { author: options.username } : {}),
        per_page: 100,
      });

      perRepoCount[fullName] = commitList.length;

      // Ambil detail file secara paralel (maks 15 commit terbaru per repo agar cepat di serverless)
      const targetCommits = commitList.slice(0, 15);
      const details = await Promise.all(
        targetCommits.map(async (item) => {
          const { data: detail } = await octokit.repos.getCommit({
            owner,
            repo,
            ref: item.sha,
          });
          const committedAt =
            item.commit.author?.date ??
            item.commit.committer?.date ??
            new Date().toISOString();

          return {
            repo: fullName,
            sha: item.sha.slice(0, 7),
            message: item.commit.message.trim(),
            committedAt,
            files: (detail.files ?? []).map((f) => f.filename),
          };
        }),
      );

      allCommits.push(...details);
    } catch (error) {
      throw mapGitHubError(error, fullName);
    }
  }

  return {
    commits: sortCommitsChronologically(allCommits),
    perRepoCount,
  };
}
