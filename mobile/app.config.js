module.exports = ({ config }) => {
  const projectId = process.env.EAS_PROJECT_ID;
  return projectId
    ? { ...config, extra: { ...config.extra, eas: { projectId } } }
    : config;
};
