module.exports = {
  testTimeout: 30000,
  projects: ["ios", "android"].map(platform => ({
    displayName: platform,
    preset: "jest-expo/" + platform,
    testMatch: ["<rootDir>/checks/*.screen.tsx"]
  }))
};
