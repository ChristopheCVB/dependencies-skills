import { defineConfig } from 'oxfmt'

export default defineConfig({
  arrowParens: 'avoid',
  bracketSpacing: true,
  embeddedLanguageFormatting: 'off',
  endOfLine: 'lf',
  ignorePatterns: ['/.agents/skills/'],
  insertFinalNewline: true,
  semi: false,
  singleQuote: true,
  tabWidth: 2,
  trailingComma: 'all',
  useTabs: false,
})
