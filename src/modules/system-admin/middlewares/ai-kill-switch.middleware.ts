import type { RequestHandler } from 'express';
import { prisma } from '../../../infrastructure/database/prisma.js';
import { AppError } from '../../../shared/errors/app.error.js';

export async function assertAiEnabled(): Promise<void> {
  const setting = await prisma.systemSetting.findUnique({
    where: { id: 'default' },
    select: { isAiDisabled: true, maintenanceMessage: true },
  });
  if (setting?.isAiDisabled) {
    throw new AppError(
      503,
      'AI_SERVICE_DISABLED',
      setting.maintenanceMessage?.trim() ||
        'AI services are temporarily disabled by System Administrator',
    );
  }
}

export const requireAiEnabled: RequestHandler = async (_request, _response, next) => {
  try {
    await assertAiEnabled();
    next();
  } catch (error) {
    next(error);
  }
};
