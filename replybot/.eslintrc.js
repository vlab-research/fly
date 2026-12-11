module.exports = {
  env: {
    node: true,
    es6: true,
    mocha: true,
  },
  extends: ['eslint:recommended'],
  parserOptions: {
    ecmaVersion: 2018,
  },
  // Node 22 provides fetch as a global; eslint 6's node env predates it.
  globals: {
    fetch: 'readonly',
  },
  rules: {
    'no-unused-vars': ['error', { varsIgnorePattern: "__", argsIgnorePattern: "__" }],
    'no-constant-condition': 'off'
  },
  overrides: [
    {
      files: ['*.test.js'],
      rules: {
        'no-unused-vars': 'off'
      }
    }
  ]
};
