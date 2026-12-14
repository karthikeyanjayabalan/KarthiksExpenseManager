import { merge, parseData, serialize } from './core.js';

const FILE = 'expenses.json';

function encode(text) {
  let bin = '';
  for (const b of new TextEncoder().encode(text)) bin += String.fromCharCode(b);
  return btoa(bin);
}
const decode = b64 => new TextDecoder().decode(Uint8Array.from(atob(b64.replace(/\s/g, '')), c => c.charCodeAt(0)));

async function api(config, path, options = {}, allowed = []) {
  let res;
  try {
    res = await fetch(`https://api.github.com/repos/${config.repo}${path}`, {
      ...options,
      cache: 'no-store',
      headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${config.token}` },
    });
  } catch {
    throw new Error('Could not reach GitHub. Your changes are saved on this device.');
  }
  if (res.ok || allowed.includes(res.status)) return res;
  const messages = {
    401: 'GitHub rejected the token. It may have expired.',
    403: 'GitHub refused access. Check that the token has Contents read and write permission.',
    404: 'Repository not found, or the token has no access to it.',
  };
  throw new Error(messages[res.status] ?? `GitHub returned an error (${res.status}).`);
}

export async function checkRepo(config) {
  const repo = await (await api(config, '')).json();
  if (!repo.private) throw new Error('That repository is public. Choose a private one so your expenses stay private.');
}

async function readRemote(config) {
  const res = await api(config, `/contents/${FILE}`, {}, [404]);
  if (res.status === 404) return { records: {}, sha: undefined };
  let file = await res.json();
  const sha = file.sha;
  // Files over 1 MB come back without content, so read the blob instead.
  if (file.encoding !== 'base64') file = await (await api(config, `/git/blobs/${sha}`)).json();
  return { records: parseData(decode(file.content)), sha };
}

// Pull, merge, then push. If another device pushed first, start again from its version.
export async function syncOnce(config, getLocal, applyMerged) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const remote = await readRemote(config);
    const merged = merge(getLocal(), remote.records);
    applyMerged(merged);
    const text = serialize(merged);
    if (text === serialize(remote.records)) return;
    const res = await api(config, `/contents/${FILE}`, {
      method: 'PUT',
      body: JSON.stringify({ message: 'Update expenses', content: encode(text), sha: remote.sha }),
    }, [409, 422]);
    if (res.ok) return;
  }
  throw new Error('GitHub is busy. Your changes are saved here; try again shortly.');
}
