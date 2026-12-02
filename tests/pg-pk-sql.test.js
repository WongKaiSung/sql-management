'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

// PostgreSQL cannot infer the type of a bare $n passed to format() (variadic "any"):
// "could not determine data type of parameter $1". Every such placeholder needs a cast.
test('every $n placeholder passed to format() carries an explicit cast', () => {
  const offenders = [];
  for (const f of ['server.js', 'pg-admin.js', 'pg-tx.js']) {
    const src = fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
    const re = /format\s*\(([^)]*)\)/g;
    let m;
    while ((m = re.exec(src))) {
      const bare = m[1].match(/\$\d+(?!\s*::)(?!\d)/g);
      if (bare) offenders.push(`${f}: ${m[0]}`);
    }
  }
  assert.deepStrictEqual(offenders, []);
});
