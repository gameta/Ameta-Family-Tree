const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// DATA_FILE override exists so the tools can be tested against a throwaway file.
const ENC_FILE = process.env.DATA_FILE || path.join(__dirname, '..', 'd7k9x2.enc');

function decrypt(password) {
  const b64 = fs.readFileSync(ENC_FILE, 'utf8');
  const buf = Buffer.from(b64, 'base64');
  const salt = buf.slice(0, 16);
  const iv = buf.slice(16, 28);
  const tag = buf.slice(28, 44);
  const ciphertext = buf.slice(44);
  const key = crypto.pbkdf2Sync(password, salt, 100000, 32, 'sha256');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return JSON.parse(decipher.update(ciphertext, null, 'utf8') + decipher.final('utf8'));
}

function encrypt(password, data) {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = crypto.pbkdf2Sync(password, salt, 100000, 32, 'sha256');
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(data, null, 2), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  const combined = Buffer.concat([salt, iv, tag, encrypted]);
  fs.writeFileSync(ENC_FILE, combined.toString('base64'));
}

function parseIssueBody(body) {
  const fields = {};
  const patterns = {
    name: /\*\*Full Name:\*\*\s*(.+)/i,
    gender: /\*\*Gender:\*\*\s*(.+)/i,
    father: /\*\*Father's Name:\*\*\s*(.+)/i,
    mother: /\*\*Mother's Name:\*\*\s*(.+)/i,
    spouse: /\*\*Spouse's Name:\*\*\s*(.+)/i,
    birthYear: /\*\*Birth Year:\*\*\s*(.+)/i,
    gotra: /\*\*Gotra:\*\*\s*(.+)/i,
    nativeTown: /\*\*Native Town:\*\*\s*(.+)/i,
    children: /\*\*Children:\*\*\s*(.+)/i,
    submitter: /\*\*Submitted By:\*\*\s*(.+)/i,
  };
  for (const [key, regex] of Object.entries(patterns)) {
    const match = body.match(regex);
    if (match) fields[key] = match[1].trim();
  }
  return fields;
}

function normalize(name) {
  return name.toLowerCase().replace(/\s+/g, ' ').trim();
}

function findConflicts(data, newName, fatherName) {
  const norm = normalize(newName);
  const conflicts = [];
  for (const [id, node] of Object.entries(data.nodes)) {
    if (normalize(node.name) === norm) {
      const father = data.edges.find(e => e.type === 'isFatherOf' && e.target === id);
      const fatherNode = father ? data.nodes[father.source] : null;
      conflicts.push({
        id,
        name: node.name,
        gender: node.gender,
        gotra: node.gotra,
        nativeTown: node.nativeTown,
        fatherName: fatherNode ? fatherNode.name : 'unknown',
      });
    }
  }
  return conflicts;
}

function getNextId(data) {
  const ids = Object.keys(data.nodes).map(id => parseInt(id.replace('ii', ''), 10));
  const max = Math.max(...ids);
  return 'ii' + String(max + 1).padStart(4, '0');
}

function findPersonByName(data, name) {
  if (!name) return null;
  const norm = normalize(name);
  for (const [id, node] of Object.entries(data.nodes)) {
    if (normalize(node.name) === norm) return id;
  }
  return null;
}

function findOrCreate(data, name, hints) {
  if (!name) return null;
  const existing = findPersonByName(data, name);
  if (existing) return { id: existing, created: false };
  const newId = getNextId(data);
  const node = { name };
  if (hints.gender) node.gender = hints.gender;
  data.nodes[newId] = node;
  return { id: newId, created: true };
}

function addPerson(data, fields) {
  const newId = getNextId(data);
  const node = { name: fields.name };
  if (fields.gender) node.gender = fields.gender === 'Male' ? 'M' : 'F';
  if (fields.gotra) node.gotra = fields.gotra;
  if (fields.nativeTown) node.nativeTown = fields.nativeTown;
  if (fields.birthYear) node.birthYear = parseInt(fields.birthYear, 10) || undefined;

  data.nodes[newId] = node;

  const linked = [];
  const created = [];

  if (fields.father) {
    const father = findOrCreate(data, fields.father, { gender: 'M' });
    data.edges.push({ source: father.id, type: 'isFatherOf', target: newId });
    if (father.created) {
      created.push(`Father: ${fields.father} (${father.id})`);
    } else {
      linked.push(`Father: ${fields.father}`);
    }
  }

  if (fields.mother) {
    const mother = findOrCreate(data, fields.mother, { gender: 'F' });
    data.edges.push({ source: mother.id, type: 'isMotherOf', target: newId });
    if (mother.created) {
      created.push(`Mother: ${fields.mother} (${mother.id})`);
    } else {
      linked.push(`Mother: ${fields.mother}`);
    }
  }

  // If both father and mother are known, ensure they're linked as spouses
  const warnings = [];
  if (fields.father && fields.mother) {
    const fatherId = findPersonByName(data, fields.father);
    const motherId = findPersonByName(data, fields.mother);
    if (fatherId && motherId) {
      const alreadySpouses = data.edges.some(e =>
        e.type === 'isSpouseOf' &&
        ((e.source === fatherId && e.target === motherId) ||
         (e.source === motherId && e.target === fatherId))
      );
      if (!alreadySpouses) {
        // Check if either parent already has a different spouse
        const fatherSpouses = data.edges
          .filter(e => e.type === 'isSpouseOf' && (e.source === fatherId || e.target === fatherId))
          .map(e => e.source === fatherId ? e.target : e.source)
          .map(id => data.nodes[id]?.name || id);
        const motherSpouses = data.edges
          .filter(e => e.type === 'isSpouseOf' && (e.source === motherId || e.target === motherId))
          .map(e => e.source === motherId ? e.target : e.source)
          .map(id => data.nodes[id]?.name || id);

        if (fatherSpouses.length > 0) {
          warnings.push(`${fields.father} already has spouse(s): ${fatherSpouses.join(', ')}. Adding ${fields.mother} as additional spouse — verify this is correct.`);
        }
        if (motherSpouses.length > 0) {
          warnings.push(`${fields.mother} already has spouse(s): ${motherSpouses.join(', ')}. Adding ${fields.father} as additional spouse — verify this is correct.`);
        }

        data.edges.push({ source: fatherId, type: 'isSpouseOf', target: motherId });
        linked.push(`Parents linked as spouses: ${fields.father} & ${fields.mother}`);
      }
    }
  }

  if (fields.spouse) {
    const spouseGender = node.gender === 'M' ? 'F' : node.gender === 'F' ? 'M' : null;
    const spouse = findOrCreate(data, fields.spouse, { gender: spouseGender });
    data.edges.push({ source: newId, type: 'isSpouseOf', target: spouse.id });
    if (spouse.created) {
      created.push(`Spouse: ${fields.spouse} (${spouse.id})`);
    } else {
      linked.push(`Spouse: ${fields.spouse}`);
    }
  }

  if (fields.children) {
    const childNames = fields.children.split('\n').map(c => c.trim()).filter(Boolean);
    for (const childName of childNames) {
      const child = findOrCreate(data, childName, {});
      const edgeType = node.gender === 'M' ? 'isFatherOf' : 'isMotherOf';
      data.edges.push({ source: newId, type: edgeType, target: child.id });
      if (child.created) {
        created.push(`Child: ${childName} (${child.id})`);
      } else {
        linked.push(`Child: ${childName}`);
      }
    }
  }

  return { newId, node, linked, created, warnings };
}

module.exports = { decrypt, encrypt, normalize, getNextId, findPersonByName };

if (require.main === module) main();

function main() {
const password = process.env.ENCRYPTION_KEY;
const issueBody = process.env.ISSUE_BODY;
const mode = process.argv[2] || 'check';

if (!password || !issueBody) {
  console.error('Missing ENCRYPTION_KEY or ISSUE_BODY env vars');
  process.exit(1);
}

const fields = parseIssueBody(issueBody);

if (!fields.name) {
  console.log('::set-output name=status::error');
  console.log('::set-output name=message::Could not parse member name from issue body');
  process.exit(0);
}

const data = decrypt(password);
const conflicts = findConflicts(data, fields.name, fields.father);

if (mode === 'check') {
  if (conflicts.length > 0) {
    const details = conflicts.map(c =>
      `- **${c.name}** (ID: ${c.id}, Father: ${c.fatherName}, Gotra: ${c.gotra || 'n/a'}, Town: ${c.nativeTown || 'n/a'})`
    ).join('\n');
    const msg = `A person with a similar name already exists in the tree:\n\n${details}\n\n` +
      `Is this the **same person** or a **different person**?\n` +
      `- Reply **"different person"** to add them as a new entry\n` +
      `- Reply **"same person"** to skip (and describe any updates needed)`;
    console.log(`::set-output name=status::conflict`);
    console.log(`::set-output name=message::${msg.replace(/\n/g, '%0A')}`);
  } else {
    console.log(`::set-output name=status::clear`);
    console.log(`::set-output name=message::No conflicts found`);
  }
}

if (mode === 'add') {
  const result = addPerson(data, fields);
  encrypt(password, data);
  let msg = `Added **${fields.name}** as \`${result.newId}\``;
  if (result.linked.length > 0) {
    msg += `\n\n**Linked to existing members:**\n${result.linked.map(l => '- ✅ ' + l).join('\n')}`;
  }
  if (result.created.length > 0) {
    msg += `\n\n**Auto-created as placeholders (name only):**\n${result.created.map(l => '- 🆕 ' + l).join('\n')}`;
    msg += `\n\n_These were not in the tree yet, so they were added with minimal info. Submit separate issues to fill in their details (gotra, birth year, native town, etc.)._`;
  }
  if (result.warnings.length > 0) {
    msg += `\n\n**⚠️ Needs attention:**\n${result.warnings.map(w => '- ' + w).join('\n')}`;
  }
  console.log(`::set-output name=status::added`);
  console.log(`::set-output name=message::${msg.replace(/\n/g, '%0A')}`);
  console.log(`::set-output name=new_id::${result.newId}`);
}
}
