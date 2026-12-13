'use strict';

const js = require('@eslint/js');
const globals = require('globals');
const homeyApp = require('eslint-plugin-homey-app');

module.exports = [
  // settings/ runs in the browser; the others are build output, references and analysis notes.
  { ignores: ['node_modules/', '.homeybuild/', '_reference/', 'analise/', 'settings/'] },
  js.configs.recommended,
  {
    languageOptions: { ecmaVersion: 2023, sourceType: 'commonjs', globals: { ...globals.node } },
    // `{ omitted, ...rest }` is how a key is dropped from an object copy.
    rules: { 'no-unused-vars': ['error', { ignoreRestSiblings: true }] },
  },
  homeyApp.configs['flat/recommended'],
];
