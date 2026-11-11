import { readFileSync, writeFileSync } from 'node:fs';
const config = JSON.parse(readFileSync('customize.config.json', 'utf8'));
writeFileSync('site.txt', 'name=' + config.name + '\nslug=' + config.slug + '\n');
