// ESLint configuration. Since ESLint 9 only this flat format is read; it holds
// the rules of the former .eslintrc.json and its ignore list, and keeps what
// ESLint 8 checked: the rules later versions changed are set back below.
import js from '@eslint/js';
import globals from 'globals';
import nodeSecurity from 'eslint-plugin-node-security';
import secureCoding from 'eslint-plugin-secure-coding';

export default [
  // Third-party code shipped as-is. Linting it would report thousands of style
  // issues in a file we must not edit: the point of vendoring is that it stays
  // byte-identical to what upstream published.
  { ignores: ['vendor/', 'node_modules/'] },
  js.configs.recommended,
  {
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: { ...globals.node, ...globals.es2021 }
    },
    rules: {
      'indent': ['error', 2],
      'linebreak-style': ['error', 'unix'],
      'quotes': ['error', 'single'],
      'semi': ['error', 'always'],
      // ESLint 9 began reporting an unused `catch (error)`; ESLint 8 did not.
      'no-unused-vars': ['warn', { caughtErrors: 'none' }],
      // Added to the recommended set by ESLint 10. Both flag existing code
      // (21 places) whose fix changes runtime behaviour (an error's cause), so
      // they wait for a change of their own rather than ride a dependency bump.
      'preserve-caught-error': 'off',
      'no-useless-assignment': 'off',
      'no-console': ['warn', { allow: ['warn', 'error'] }],
      'no-trailing-spaces': ['error'],
      'eol-last': ['error', 'always'],
      'comma-dangle': ['error', 'only-multiline'],
      'object-curly-spacing': ['error', 'always'],
      'array-bracket-spacing': ['error', 'never']
    }
  },
  {
    // Security rules (eslint-plugin-node-security, eslint-plugin-secure-coding).
    files: ['src/**/*.js'],
    plugins: { 'node-security': nodeSecurity, 'secure-coding': secureCoding },
    rules: {
      // zlib/unzip with no output cap (decompression bombs; the .xlsx import)
      'node-security/no-unbounded-decompression': 'error',
      // Archive entries written outside the target directory (zip slip)
      'node-security/no-zip-slip': 'error',
      // A command string assembled from variables for child_process or a remote shell
      'node-security/no-shell-injection': 'error',
      'node-security/no-dynamic-command-string': 'error',
      // child_process calls with a command built at runtime
      'node-security/detect-child-process': 'error',
      // eval / new Function / vm on a non-literal string
      'node-security/detect-eval-with-expression': 'error',
      // Secrets or tokens compared with === instead of timingSafeEqual
      'node-security/no-timing-unsafe-compare': 'error',
      // rejectUnauthorized: false and other TLS-verification bypasses
      'node-security/no-self-signed-certs': 'error',
      // Server-side requests to a URL built from outside data (SSRF)
      'node-security/no-ssrf': 'error',
      // Secrets, tokens and keys written to logs or responses
      'secure-coding/no-sensitive-data-exposure': 'error',
      // Unsanitised input written to logs (forged log lines)
      'secure-coding/no-log-injection': 'error',
      // Credentials, tokens or keys hardcoded in source
      'secure-coding/no-hardcoded-credentials': 'error',
      // Untrusted data passed to unsafe deserializers
      'secure-coding/no-unsafe-deserialization': 'error'
    }
  }
];
