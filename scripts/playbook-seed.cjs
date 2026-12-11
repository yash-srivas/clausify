const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const playbooks = require('../db/playbooks.json');

function stableId(identity) {
  const bytes = createHash('sha256').update('clausify/demo-playbook/' + identity).digest('hex');
  return bytes.slice(0,8) + '-' + bytes.slice(8,12) + '-5' + bytes.slice(13,16) + '-8' + bytes.slice(17,20) + '-' + bytes.slice(20,32);
}

const sql = value => "'" + value.replaceAll("'", "''") + "'";
const asJson = value => sql(JSON.stringify(value)) + '::jsonb';

function playbookSeedSql() {
  const statements = [];
  for (const book of playbooks) {
    const { key, name, version, items, ...profile } = book;
    assert.equal(version, 1);
    assert.equal(new Set(items.map(item => item.category)).size, items.length);
    const id = sql(stableId(key + '/' + version));
    const header = asJson({ ...profile, key });
    statements.push('INSERT INTO public.templates (id,name,description,version,status,playbook_profile) VALUES (' +
      [id, sql(name), sql(profile.provenance), version, "'active'", header].join(',') + ') ON CONFLICT (id) DO NOTHING;');
    statements.push("DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM public.templates WHERE id=" + id +
      ' AND organization_id IS NULL AND version=' + version + ' AND status=\'active\' AND name=' + sql(name) +
      ' AND playbook_profile=' + header + ") THEN RAISE EXCEPTION 'Structured playbook header differs from seed version'; END IF; END $$;");
    for (const item of items) {
      const {category, title, standard, required, ...comparison} = item;
      const clauseId = sql(stableId(key + '/' + version + '/' + category));
      const details = asJson(comparison);
      statements.push('INSERT INTO public.template_clauses (id,template_id,clause_type,title,text,is_required,version,comparison) VALUES (' +
        [clauseId,id,sql(category),sql(title),sql(standard),required,version,details].join(',') + ') ON CONFLICT (id) DO NOTHING;');
      statements.push('DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM public.template_clauses WHERE id=' + clauseId +
        ' AND template_id=' + id + ' AND clause_type=' + sql(category) + ' AND title=' + sql(title) + ' AND text=' + sql(standard) +
        ' AND is_required=' + required + ' AND version=' + version + ' AND comparison=' + details +
        ") THEN RAISE EXCEPTION 'Structured benchmark clause differs from seed version'; END IF; END $$;");
    }
    statements.push('DO $$ BEGIN IF (SELECT count(*) FROM public.template_clauses WHERE template_id=' + id + ') <> ' + items.length +
      " THEN RAISE EXCEPTION 'Structured benchmark clause count differs from seed version'; END IF; END $$;");
  }
  return statements.join('\n');
}

module.exports = { playbookSeedSql, stableId };

if (require.main === module) {
  const { spawnSync } = require('node:child_process');
  const { readFileSync } = require('node:fs');
  const path = require('node:path');
  function docker(args, input) {
    const result = spawnSync('docker', args, { input, windowsHide: true, encoding: 'utf8', timeout: 40000 });
    if (result.status !== 0) throw new Error(`Isolated playbook seed failed (${args[0]})`);
    return result.stdout.trim();
  }
  const name = 'clausify_guide_demo';
  const box = docker(['ps','--no-trunc','--filter',`name=^${name}$`,'--filter','label=clausify.guide-demo','--format','{{.ID}}']);
  assert.match(box, /^[a-f0-9]{64}$/);
  assert.equal(docker(['port', box, '5432/tcp']), '127.0.0.1:55435');
  const migration = readFileSync(path.join(__dirname, '../db/migrations/009_structured_playbooks.sql'), 'utf8');
  const guard = `DO $$BEGIN IF current_database() <> '${name}' OR to_regclass('public.evidence_snapshots') IS NULL
                 THEN RAISE EXCEPTION 'wrong demo database'; END IF; END$$;`;
  docker(['exec','-i',box,'psql','-X','-q','-1','-U','postgres','-d',name,'-v','ON_ERROR_STOP=1','-f','-'],
    `${guard}\n${migration}\n${playbookSeedSql()}`);
  console.log(`Seed verified: ${playbooks.map(book => `${book.name} (${book.items.length})`).join(', ')}`);
}
