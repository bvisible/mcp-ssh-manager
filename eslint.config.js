// ESLint configuration. Since ESLint 9 only this flat format is read; it holds
// the rules of the former .eslintrc.json and its ignore list, and keeps what
// ESLint 8 checked: the rules later versions changed are set back below.
import js from '@eslint/js';
import globals from 'globals';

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
  }
];
