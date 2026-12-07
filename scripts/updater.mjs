import yaml from 'yaml'
import { existsSync, readFileSync, writeFileSync } from 'fs'
import { extractVersionSection } from './changelog.mjs'

const pkg = readFileSync('package.json', 'utf-8')
const rawChangelog = readFileSync('changelog.md', 'utf-8')
const { version } = JSON.parse(pkg)

let changelog = extractVersionSection(rawChangelog, version)
const tag = version.startsWith('v') ? version : `v${version}`
const repo = process.env.GITHUB_REPOSITORY || 'wilszzz/uzurnet'
const downloadUrl = `https://github.com/${repo}/releases/download/${tag}`

const badge = (format, label, logo) =>
  `https://img.shields.io/badge/${format}-default?style=flat&logo=${logo}&label=${encodeURIComponent(label)}`

const link = (url, format, label, logo) =>
  `<a href="${url}"><img src="${badge(format, label, logo)}"></a>`

if (process.env.SKIP_CHANGELOG !== '1' && !changelog.includes('Ссылки для скачивания')) {
  changelog += '\n### Ссылки для скачивания:\n\n#### Windows 10/11 (64-bit):\n\n'
  changelog += link(`${downloadUrl}/UzurNet_x64-setup.exe`, 'EXE', 'Установщик (64-bit)', 'windows') + ' '
  changelog += link(`${downloadUrl}/UzurNet_x64-portable.7z`, '7Z', 'Портативная версия (64-bit)', 'windows') + '\n\n'
  changelog += '#### macOS Apple Silicon (M1–M4):\n\n'
  changelog += link(`${downloadUrl}/UzurNet_arm64.dmg`, 'DMG', 'Образ диска (arm64)', 'apple') + ' '
  changelog += link(`${downloadUrl}/UzurNet_arm64.pkg`, 'PKG', 'Установщик (arm64)', 'apple') + '\n\n'
  changelog += '#### macOS Intel (x64):\n\n'
  changelog += link(`${downloadUrl}/UzurNet_x64.dmg`, 'DMG', 'Образ диска (x64)', 'apple') + ' '
  changelog += link(`${downloadUrl}/UzurNet_x64.pkg`, 'PKG', 'Установщик (x64)', 'apple') + '\n\n'
}

let builderMetadata = {}
if (existsSync('dist/latest.yml')) {
  try {
    builderMetadata = yaml.parse(readFileSync('dist/latest.yml', 'utf-8')) || {}
  } catch {}
}

const latest = {
  ...builderMetadata,
  version,
  releaseNotes: changelog,
  changelog
}

writeFileSync('latest.yml', yaml.stringify(latest))
if (existsSync('dist')) {
  writeFileSync('dist/latest.yml', yaml.stringify(latest))
}
writeFileSync('changelog.md', changelog)
