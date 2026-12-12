export const appConfig = {
  port: Number(process.env.PORT ?? 3000),
  backgroundWorkersEnabled: process.env.BACKGROUND_WORKERS_ENABLED !== 'false',
  internalServiceKey: process.env.INTERNAL_SERVICE_KEY ?? '',
  aiServiceUrl: process.env.AI_SERVICE_URL ?? 'http://localhost:8000',
  aiServiceApiKey: process.env.AI_SERVICE_API_KEY ?? '',
};
