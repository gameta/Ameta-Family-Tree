// Family tree photo/drawing intake.
//
//   node tools/tree-photo.js extract   -> read photo(s) on the issue with a GitHub Models
//                                         vision model, post an editable draft comment
//   node tools/tree-photo.js add       -> after the admin adds the `approved` label, take the
//                                         reviewed draft and merge it into d7k9x2.enc
//
// Env: GITHUB_TOKEN, REPO (owner/name), ISSUE_NUMBER, ISSUE_BODY, EVENT_ACTION,
//      ENCRYPTION_KEY (add only), MODELS (optional, comma-separated).
// Nothing user-controlled is ever passed through a shell: comments are posted via the REST API
// from here, and `add` writes its report to RESULT_FILE for the workflow to post with -F.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { decrypt, encrypt, normalize, getNextId } = require('./process-issue');

const DATA_MARKER = '<!-- tree-photo-data -->';
const EXTRACTED_MARKER = '<!-- tree-photo-extracted -->';
const MODELS_URL = 'https://models.github.ai/inference/chat/completions';
const DEFAULT_MODELS = ['openai/gpt-4.1', 'openai/gpt-4o'];
const MAX_IMAGES = 4;
const MAX_IMAGE_BYTES = 25 * 1024 * 1024;
const TRUSTED_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
const BOT_LOGIN = 'github-actions[bot]';

// ---------------------------------------------------------------- GitHub helpers

async function gh(method, url, body) {
  const res = await fetch(url.startsWith('http') ? url : `https://api.github.com${url}`, {
    method,
    headers: {
      Authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`GitHub API ${method} ${url} -> ${res.status} ${await res.text()}`);
  return res.status === 204 ? null : res.json();
}

const issuePath = () => `/repos/${process.env.REPO}/issues/${process.env.ISSUE_NUMBER}`;
const comment = body => gh('POST', `${issuePath()}/comments`, { body });

async function listComments() {
  const all = [];
  for (let page = 1; page < 50; page++) {
    const batch = await gh('GET', `${issuePath()}/comments?per_page=100&page=${page}`);
    all.push(...batch);
    if (batch.length < 100) break;
  }
  return all;
}

// ---------------------------------------------------------------- issue body parsing

// Issue forms render as "### Label\n\nvalue" sections; empty fields read "_No response_".
function parseFormSections(body) {
  const sections = {};
  const parts = (body || '').split(/^###\s+(.+)$/m);
  for (let i = 1; i < parts.length; i += 2) {
    const value = parts[i + 1].trim();
    sections[parts[i].trim().toLowerCase()] = value === '_No response_' ? '' : value;
  }
  return {
    surname: sections['family surname'] || '',
    connection: sections['how does this connect to the existing tree?'] || '',
    notes: sections['additional notes'] || '',
    submitter: sections['your name / relation'] || '',
  };
}

// Only GitHub-hosted attachments are fetched; arbitrary URLs in the body are ignored.
function findImageUrls(body) {
  const re = /https:\/\/(?:github\.com\/user-attachments\/assets|(?:private-)?user-images\.githubusercontent\.com)\/[^\s)"'<>\]]+/g;
  return [...new Set((body || '').match(re) || [])].slice(0, MAX_IMAGES);
}

// ---------------------------------------------------------------- images

async function download(url) {
  let res = await fetch(url, { redirect: 'follow' });
  if (!res.ok && process.env.GITHUB_TOKEN) {
    res = await fetch(url, { redirect: 'follow', headers: { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` } });
  }
  if (!res.ok) throw new Error(`download failed (${res.status})`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_IMAGE_BYTES) throw new Error('image larger than 25 MB');
  return { buf, type: (res.headers.get('content-type') || '').split(';')[0] };
}

function imageMagick() {
  // On Windows `convert` is the system disk-conversion tool, not ImageMagick.
  for (const cmd of process.platform === 'win32' ? ['magick'] : ['magick', 'convert']) {
    try { execFileSync(cmd, ['-version'], { stdio: 'ignore' }); return cmd; } catch { /* try next */ }
  }
  return null;
}

// Shrink to <=2048px JPEG so the request stays inside the free tier's per-request limits.
function toDataUrl({ buf, type }, magick) {
  if (magick) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'treephoto-'));
    try {
      const input = path.join(dir, 'in');
      const output = path.join(dir, 'out.jpg');
      fs.writeFileSync(input, buf);
      execFileSync(magick, [`${input}[0]`, '-auto-orient', '-resize', '2048x2048>', '-quality', '85', output], { stdio: 'ignore' });
      return `data:image/jpeg;base64,${fs.readFileSync(output).toString('base64')}`;
    } catch { /* fall back to the original bytes */ }
    finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
  if (!/^image\/(jpeg|png|webp|gif)$/.test(type)) throw new Error(`unsupported image type "${type || 'unknown'}"`);
  return `data:${type};base64,${buf.toString('base64')}`;
}

// ---------------------------------------------------------------- model

const SYSTEM_PROMPT = `You transcribe photos of hand-drawn or printed family trees (often Indian families, names may be in Hindi/Devanagari or English) into structured data.

Return ONLY a JSON object of this shape:
{
  "people": [
    {
      "name": "Full name in English (Roman) letters, e.g. Raj Vallabh Ameta",
      "nameAsWritten": "the name exactly as written on the drawing, any script",
      "gender": "M" | "F" | null,
      "birthYear": number | null,
      "father": "father's full name" | null,
      "mother": "mother's full name" | null,
      "spouses": ["spouse full name", ...],
      "notes": "anything else written next to this person, else empty"
    }
  ],
  "uncertain": ["short note for each name or link you could not read confidently"]
}

Rules:
- Include every person on the drawing exactly once. Refer to parents/spouses by the same "name" string you used for them.
- Parent-child links come from lines/branches in the drawing; spouse links from marriage marks (=, +, joined boxes, "w/o", "पत्नी", etc.).
- Transliterate Devanagari to the usual English spelling (e.g. "गौरव" -> "Gaurav", "उषा" -> "Usha").
- If a surname is given by the user and a person has no surname written, append it, but NOT for married-in women whose maiden surname is written.
- Infer gender from relationship words, titles (Shri/Smt, ji), or clearly gendered names; otherwise null.
- Never invent people, dates or links that are not on the drawing. If unsure, still give your best reading and add a note to "uncertain".`;

async function callModel(dataUrls, form) {
  const userText = [
    'Transcribe this family tree.',
    form.surname && `Family surname for names written without one: ${form.surname}`,
    form.connection && `How it connects to the existing tree (from the submitter): ${form.connection}`,
    form.notes && `Submitter notes: ${form.notes}`,
    dataUrls.length > 1 && `There are ${dataUrls.length} images; they are parts/pages of the same tree.`,
  ].filter(Boolean).join('\n');

  const models = (process.env.MODELS || '').split(',').map(s => s.trim()).filter(Boolean);
  const errors = [];
  for (const model of models.length ? models : DEFAULT_MODELS) {
    const res = await fetch(MODELS_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
        'Content-Type': 'application/json',
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      body: JSON.stringify({
        model,
        temperature: 0,
        max_tokens: 4000,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: [
            { type: 'text', text: userText },
            ...dataUrls.map(url => ({ type: 'image_url', image_url: { url, detail: 'high' } })),
          ] },
        ],
      }),
    });
    if (!res.ok) { errors.push(`${model}: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`); continue; }
    const json = await res.json();
    const text = json.choices?.[0]?.message?.content || '';
    try {
      return { model, result: JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)) };
    } catch {
      errors.push(`${model}: reply was not valid JSON`);
    }
  }
  throw new Error(errors.join('; '));
}

// ---------------------------------------------------------------- draft data

const str = v => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '');

// Coerce model or admin-edited JSON into the fields `add` understands.
function sanitize(raw) {
  const thisYear = new Date().getFullYear();
  const people = (Array.isArray(raw?.people) ? raw.people : []).slice(0, 300).map(p => {
    const gender = str(p?.gender).toUpperCase()[0];
    const year = parseInt(p?.birthYear, 10);
    const spouses = (Array.isArray(p?.spouses) ? p.spouses : [p?.spouse]).map(str).filter(Boolean);
    const out = {
      name: str(p?.name),
      nameAsWritten: str(p?.nameAsWritten),
      gender: gender === 'M' || gender === 'F' ? gender : null,
      birthYear: year >= 1700 && year <= thisYear ? year : null,
      father: str(p?.father) || null,
      mother: str(p?.mother) || null,
      spouses,
      notes: str(p?.notes),
    };
    for (const k of ['gotra', 'nativeTown', 'match']) if (str(p?.[k])) out[k] = str(p[k]);
    return out;
  }).filter(p => p.name);
  const uncertain = (Array.isArray(raw?.uncertain) ? raw.uncertain : []).map(str).filter(Boolean);
  return { people, uncertain };
}

const cell = s => String(s ?? '').replace(/[|<>]/g, c => ({ '|': '\\|', '<': '&lt;', '>': '&gt;' }[c])) || '—';
const jsonBlock = data => '```json\n' + JSON.stringify(data, null, 2).replace(/`/g, "'") + '\n```';

const HOW_TO_APPROVE = `**To add these people:**
1. Compare the table with the photo. To fix anything, edit this comment (\`···\` → *Edit*) and change the JSON below — or post a new comment containing \`${DATA_MARKER}\` and a corrected JSON code block.
2. Add the **\`approved\`** label. The latest draft from the bot or a repo collaborator is used.

People whose name already exists in the tree are **linked to that existing person**. If it is a different person with the same name, add \`"match": "new"\` to that entry; to pick a specific existing person, use \`"match": "ii0042"\`. Optional fields \`gotra\` and \`nativeTown\` can be added to any entry.`;

function renderDraft(data, { model, imageCount }) {
  const rows = data.people.map(p =>
    `| ${cell(p.name)}${p.nameAsWritten && p.nameAsWritten !== p.name ? ` (${cell(p.nameAsWritten)})` : ''} | ${cell(p.gender)} | ${cell(p.birthYear)} | ${cell(p.father)} | ${cell(p.mother)} | ${cell(p.spouses.join(', '))} | ${cell(p.notes)} |`);
  return [
    DATA_MARKER, EXTRACTED_MARKER,
    `## 🤖 Draft read from ${imageCount} photo${imageCount > 1 ? 's' : ''} — ${data.people.length} ${data.people.length === 1 ? 'person' : 'people'}`,
    '',
    '| Name | Gender | Born | Father | Mother | Spouse(s) | Notes |',
    '|---|---|---|---|---|---|---|',
    ...rows,
    '',
    data.uncertain.length ? `**⚠️ Could not read confidently:**\n${data.uncertain.map(u => `- ${cell(u)}`).join('\n')}\n` : '',
    HOW_TO_APPROVE,
    '',
    jsonBlock(data),
    '',
    `<sub>Read by \`${model}\` via GitHub Models. AI can misread handwriting — always check against the photo.</sub>`,
  ].join('\n');
}

function renderManual(reason) {
  const template = { people: [{ name: 'Full Name', gender: 'M', birthYear: null, father: null, mother: null, spouses: [], notes: '' }], uncertain: [] };
  return [
    DATA_MARKER,
    `## ✍️ Couldn't read the photo automatically`,
    '',
    `Reason: ${cell(reason)}`,
    '',
    'You can still add the people by hand: edit this comment, fill in one entry per person in the JSON below, then follow the steps. ' +
      'To retry the automatic reading instead, add the **`re-extract`** label.',
    '',
    HOW_TO_APPROVE,
    '',
    jsonBlock(template),
  ].join('\n');
}

// ---------------------------------------------------------------- extract

async function extract() {
  const body = process.env.ISSUE_BODY || '';
  const comments = await listComments();

  // On plain edits, don't spend free-tier quota again once a draft exists (use `re-extract`).
  if (process.env.EVENT_ACTION === 'edited' &&
      comments.some(c => c.user?.login === BOT_LOGIN && c.body?.includes(EXTRACTED_MARKER))) {
    console.log('Draft already exists; skipping. Add the re-extract label to read again.');
    return;
  }

  const urls = findImageUrls(body);
  if (!urls.length) {
    await comment(renderManual('No uploaded image found. Edit the issue and drag the photo into the "Photo(s) of the Tree" box (wait for the upload to finish).'));
    return;
  }

  const magick = imageMagick();
  const dataUrls = [];
  const problems = [];
  for (const [i, url] of urls.entries()) {
    try { dataUrls.push(toDataUrl(await download(url), magick)); }
    catch (e) { problems.push(`image ${i + 1}: ${e.message}`); }
  }
  if (!dataUrls.length) { await comment(renderManual(problems.join('; '))); return; }

  try {
    const { model, result } = await callModel(dataUrls, parseFormSections(body));
    const data = sanitize(result);
    if (problems.length) data.uncertain.push(`Skipped ${problems.join('; ')}`);
    if (!data.people.length) throw new Error('the model found no people in the image');
    await comment(renderDraft(data, { model, imageCount: dataUrls.length }));
  } catch (e) {
    console.error(e);
    await comment(renderManual(`AI reading failed (${e.message.slice(0, 300)})`));
  }
}

// ---------------------------------------------------------------- add

function latestDraft(comments) {
  const trusted = comments.filter(c => c.body?.includes(DATA_MARKER) &&
    (c.user?.login === BOT_LOGIN || TRUSTED_ASSOCIATIONS.has(c.author_association)));
  const last = trusted[trusted.length - 1];
  if (!last) throw new Error(`no draft comment found (needs \`${DATA_MARKER}\` and a JSON code block, posted by the bot or a collaborator)`);
  // Last fenced json block that starts at the beginning of a line (ignores inline mentions).
  const blocks = [...last.body.replace(/\r\n/g, '\n').matchAll(/^```json[ \t]*\n([\s\S]*?)^```/gm)];
  if (!blocks.length) throw new Error('the latest draft comment has no JSON code block');
  try { return sanitize(JSON.parse(blocks[blocks.length - 1][1])); }
  catch (e) { throw new Error(`the JSON in the latest draft is invalid: ${e.message}`); }
}

// Merge a reviewed draft into the tree. Returns a report; throws {conflicts} if names are ambiguous.
function mergeDraft(data, draft) {
  const report = { created: [], linked: [], placeholders: [], filled: [], edges: 0, warnings: [] };
  const label = id => `${cell(data.nodes[id].name)} (\`${id}\`)`;

  const byName = new Map(); // normalized name -> [ids] in the existing tree
  for (const [id, node] of Object.entries(data.nodes)) {
    const key = normalize(node.name || '');
    byName.set(key, [...(byName.get(key) || []), id]);
  }
  const fatherOf = id => {
    const e = data.edges.find(x => x.type === 'isFatherOf' && x.target === id);
    return e ? data.nodes[e.source]?.name : 'unknown';
  };

  // 1. Resolve every person on the draft, refusing to guess between same-named people.
  const conflicts = [];
  const resolved = new Map(); // normalized draft name -> id
  const newNode = (fields) => {
    const id = getNextId(data);
    data.nodes[id] = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== null && v !== undefined && v !== ''));
    return id;
  };
  for (const p of draft.people) {
    const key = normalize(p.name);
    if (resolved.has(key)) { report.warnings.push(`"${p.name}" appears twice in the draft; used the first entry.`); continue; }
    const matches = byName.get(key) || [];
    let id;
    if (p.match && /^ii\d+$/.test(p.match)) {
      if (!data.nodes[p.match]) { conflicts.push(`- **${cell(p.name)}**: \`"match": "${cell(p.match)}"\` is not an ID in the tree`); continue; }
      id = p.match;
    } else if (p.match === 'new' || matches.length === 0) {
      id = newNode({ name: p.name, gender: p.gender, birthYear: p.birthYear, gotra: p.gotra, nativeTown: p.nativeTown });
      report.created.push(label(id));
    } else if (matches.length === 1) {
      id = matches[0];
    } else {
      conflicts.push(`- **${cell(p.name)}** matches ${matches.length} people: ` +
        matches.map(m => `\`${m}\` (father: ${cell(fatherOf(m))})`).join(', ') + ` → set \`"match"\` to one of these IDs, or \`"new"\``);
      continue;
    }
    if (!report.created.includes(label(id))) {
      report.linked.push(label(id));
      const node = data.nodes[id];
      for (const k of ['gender', 'birthYear', 'gotra', 'nativeTown']) {
        if (p[k] && !node[k]) { node[k] = p[k]; report.filled.push(`${label(id)}: ${k} = ${p[k]}`); }
      }
    }
    resolved.set(key, id);
  }

  // 2. Relatives referenced by name: draft person, else existing person, else a placeholder.
  const ref = (name, gender) => {
    const key = normalize(name);
    if (resolved.has(key)) return resolved.get(key);
    const matches = byName.get(key) || [];
    if (matches.length > 1) {
      conflicts.push(`- **${cell(name)}** (referenced as a relative) matches ${matches.length} people: ` +
        matches.map(m => `\`${m}\``).join(', ') + ` → add them as their own entry with \`"match"\` set to the right ID`);
      return null;
    }
    const id = matches[0] || newNode({ name, gender });
    if (!matches[0]) report.placeholders.push(label(id));
    resolved.set(key, id);
    return id;
  };
  const links = draft.people.map(p => {
    const self = resolved.get(normalize(p.name));
    if (!self) return null;
    const selfGender = data.nodes[self].gender;
    return {
      self,
      father: p.father ? ref(p.father, 'M') : null,
      mother: p.mother ? ref(p.mother, 'F') : null,
      spouses: p.spouses.map(s => ref(s, selfGender === 'M' ? 'F' : selfGender === 'F' ? 'M' : null)),
    };
  }).filter(Boolean);

  if (conflicts.length) { const e = new Error('ambiguous names'); e.conflicts = conflicts; throw e; }

  // 3. Edges, skipping any that already exist.
  const spousesOf = id => data.edges.filter(e => e.type === 'isSpouseOf' && (e.source === id || e.target === id))
    .map(e => (e.source === id ? e.target : e.source));
  const addEdge = (source, type, target) => {
    if (!source || !target || source === target) return;
    const exists = data.edges.some(e => e.type === type &&
      ((e.source === source && e.target === target) || (type === 'isSpouseOf' && e.source === target && e.target === source)));
    if (exists) return;
    if (type === 'isSpouseOf') {
      for (const [a, b] of [[source, target], [target, source]]) {
        const others = spousesOf(a).filter(x => x !== b);
        if (others.length) report.warnings.push(`${label(a)} already has spouse(s) ${others.map(label).join(', ')}; ${label(b)} added as an additional spouse — verify.`);
      }
    }
    data.edges.push({ source, type, target });
    report.edges++;
  };
  for (const l of links) {
    addEdge(l.father, 'isFatherOf', l.self);
    addEdge(l.mother, 'isMotherOf', l.self);
    for (const s of l.spouses) addEdge(l.self, 'isSpouseOf', s);
    addEdge(l.father, 'isSpouseOf', l.mother); // parents of a child are a couple
  }
  return report;
}

function renderReport(r) {
  const list = (title, items) => (items.length ? `\n**${title}:**\n${items.map(i => `- ${i}`).join('\n')}\n` : '');
  return `## ✅ Added to the family tree\n\n${r.created.length} new, ${r.linked.length} linked to existing people, ` +
    `${r.placeholders.length} placeholders, ${r.edges} new relationships.\n` +
    list('🆕 New people', r.created) +
    list('🔗 Linked to people already in the tree', r.linked) +
    list('👤 Placeholders (name only — relatives mentioned but not drawn)', r.placeholders) +
    list('📝 Details filled in on existing people', r.filled) +
    list('⚠️ Needs attention', r.warnings);
}

function setOutput(name, value) {
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
  console.log(`${name}=${value}`);
}

async function add() {
  const resultFile = process.env.RESULT_FILE || path.join(process.env.RUNNER_TEMP || '.', 'tree-photo-result.md');
  if (!process.env.ENCRYPTION_KEY) throw new Error('ENCRYPTION_KEY is not set');
  let draft;
  try {
    draft = latestDraft(await listComments());
    if (!draft.people.length) throw new Error('the draft has no people');
  } catch (e) {
    fs.writeFileSync(resultFile, `## ❌ Could not add\n\n${e.message}\n\nFix the draft, then add the \`approved\` label again.`);
    return setOutput('status', 'error');
  }

  const data = decrypt(process.env.ENCRYPTION_KEY);
  try {
    const report = mergeDraft(data, draft);
    encrypt(process.env.ENCRYPTION_KEY, data);
    fs.writeFileSync(resultFile, renderReport(report));
    setOutput('status', 'added');
    setOutput('count', report.created.length + report.placeholders.length);
  } catch (e) {
    if (!e.conflicts) throw e;
    fs.writeFileSync(resultFile, `## ⚠️ Some names match more than one person in the tree\n\nNothing was added yet.\n\n${e.conflicts.join('\n')}\n\n` +
      'Edit the draft JSON accordingly, then add the `approved` label again.');
    setOutput('status', 'conflict');
  }
}

module.exports = { extract, add, parseFormSections, findImageUrls, sanitize, renderDraft, renderManual, latestDraft, mergeDraft, renderReport };

if (require.main === module) {
  const cmd = process.argv[2];
  const run = { extract, add }[cmd];
  if (!run) { console.error('usage: node tools/tree-photo.js extract|add'); process.exit(1); }
  run().catch(e => { console.error(e); process.exit(1); });
}
