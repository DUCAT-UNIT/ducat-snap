module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  setupFiles: ['<rootDir>/src/__tests__/setup-artifact-policy.ts'],
  transform: {
    '^.+\\.tsx?$': 'ts-jest',
    '^.+\\.svg$': '<rootDir>/scripts/jest-svg-transform.cjs',
  },
  testMatch: ['<rootDir>/src/**/__tests__/**/*.test.ts'],
  moduleNameMapper: {
    '^@ducat-unit/core/const$': '<rootDir>/src/__tests__/__mocks__/core-const.cjs',
    '^@ducat-unit/core/lib$': '<rootDir>/src/__tests__/__mocks__/core-lib.cjs',
    '^@scure/btc-signer$': '<rootDir>/src/__tests__/__mocks__/btc-signer.cjs',
  },
  modulePathIgnorePatterns: ['<rootDir>/dist', '<rootDir>/.snap'],
};
