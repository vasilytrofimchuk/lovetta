// The native apps load the web build from the server, so a plugin left out of it
// (a bare `import("@capacitor/app")`) fails only on a phone, silently (#1587).
const fs = require('fs');
const path = require('path');
const { test, expect } = require('@playwright/test');

test('the web build has no unbundled imports', () => {
  const dir = path.join(__dirname, '..', 'public', 'my', 'assets');
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.js'));
  expect(files.length).toBeGreaterThan(0);
  const bare = files.flatMap((f) => fs.readFileSync(path.join(dir, f), 'utf8').match(/\bimport\(["'](?![./]|https?:)[^"']+["']\)/g) || []);
  expect(bare).toEqual([]);
});
