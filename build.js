const fs = require('node:fs');
const path = require('node:path');

const outputDirectory = path.join(__dirname, 'dist');
fs.rmSync(outputDirectory, { recursive: true, force: true });
fs.mkdirSync(outputDirectory, { recursive: true });
fs.copyFileSync(path.join(__dirname, 'nayoms-importation.html'), path.join(outputDirectory, 'index.html'));
fs.copyFileSync(path.join(__dirname, '_redirects'), path.join(outputDirectory, '_redirects'));