#!/usr/bin/env node
// Two-way sync between a local folder and a gateway project — for agents/scripts rather than tools.
//   node scripts/sync.mjs pull  <url> <token> <project> <localDir>
//   node scripts/sync.mjs push  <url> <token> <project> <localDir> [replace|images]
//   node scripts/sync.mjs watch <url> <token> <project> <localDir>   (push the .rigby on change)
import fs from 'node:fs';
import path from 'node:path';

const [mode, base, token, project, localDir, m = 'replace'] = process.argv.slice(2);
if (!mode || !base || !token || !project || !localDir) {
  console.error('usage: sync.mjs pull|push|watch <url> <token> <project> <localDir> [replace|images]');
  process.exit(2);
}
const root = base.replace(/\/$/, '');
const auth = { Authorization: `Bearer ${token}` };
const workFile = () => {
  const f = fs.readdirSync(localDir).find((n) => n.endsWith('.rigby'));
  if (!f) throw new Error(`no .rigby in ${localDir}`);
  return path.join(localDir, f);
};
const pull = async () => {
  const res = await fetch(`${root}/api/projects/${project}/archive`, { headers: auth });
  if (!res.ok) throw new Error(`pull failed: ${res.status}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  fs.mkdirSync(localDir, { recursive: true });
  fs.writeFileSync(path.join(localDir, `${project}.rigby`), bytes);
  console.log(`pulled ${(bytes.length / 1024).toFixed(0)} KB -> ${localDir}/${project}.rigby`);
};
const push = async () => {
  const file = workFile();
  const form = new FormData();
  form.append('file', new Blob([fs.readFileSync(file)]), path.basename(file));
  const res = await fetch(`${root}/api/projects/${project}/workfile?mode=${m}`, { method: 'POST', body: form, headers: auth });
  console.log(`push ${res.status}: ${JSON.stringify(await res.json())}`);
  return res.ok;
};
if (mode === 'pull') await pull();
else if (mode === 'push') process.exit((await push()) ? 0 : 1);
else if (mode === 'watch') {
  let last = 0;
  console.log(`watching ${localDir} for .rigby changes (Ctrl-C to stop)`);
  setInterval(async () => {
    try {
      const st = fs.statSync(workFile());
      if (st.mtimeMs !== last) {
        last = st.mtimeMs;
        await push();
      }
    } catch (e) {
      console.error(e.message);
    }
  }, 3000);
} else {
  console.error(`unknown mode ${mode}`);
  process.exit(2);
}
