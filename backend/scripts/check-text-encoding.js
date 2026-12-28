'use strict';

const fs = require('node:fs');
const path = require('node:path');

const projectRoot = path.resolve(__dirname, '..', '..');
const scanRoots = ['.'];
const extensions = new Set(['.css', '.html', '.js', '.json', '.md', '.sql']);
const ignoredDirectories = new Set(['.git', '.next', '.tmp', 'build', 'coverage', 'dist', 'node_modules', 'out', 'playwright-report', 'test-results']);

// Keep these as code points so the guard itself never contains damaged text.
const suspiciousEncoding = /[\u00c2\u00c3]|\u00e2(?:[\u0080-\u00bf\u201a\u201e\u2020\u20ac])|\u00ef\u00bb\u00bf|\ufffd/u;

function collectFiles(directory, files = []) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory() && ignoredDirectories.has(entry.name)) continue;
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      collectFiles(fullPath, files);
    } else if (extensions.has(path.extname(entry.name).toLowerCase())) {
      files.push(fullPath);
    }
  }
  return files;
}

const files = scanRoots.flatMap((relative) => {
  const absolute = path.join(projectRoot, relative);
  return fs.existsSync(absolute) ? collectFiles(absolute) : [];
});
const findings = [];
for (const file of files) {
  const contents = fs.readFileSync(file, 'utf8');
  const lines = contents.split(/\r?\n/u);
  lines.forEach((line, index) => {
    if (suspiciousEncoding.test(line)) {
      findings.push(`${path.relative(projectRoot, file)}:${index + 1}`);
    }
  });
}

if (findings.length) {
  console.error(`Suspicious encoding markers found in ${findings.length} line(s):`);
  for (const finding of findings) console.error(`  ${finding}`);
  process.exitCode = 1;
} else {
  console.log(`Text encoding check passed (${files.length} files scanned).`);
}
