import { Prisma } from '@prisma/client';
import { prisma } from '../../../infrastructure/database/prisma.js';

const profileSelect = {
  id: true,
  email: true,
  fullName: true,
  avatarUrl: true,
  systemRole: true,
  headline: true,
  skills: true,
  bio: true,
  status: true,
  createdAt: true,
  updatedAt: true,
} as const;

export const userRepository = {
  create(email: string, passwordHash: string, fullName: string) {
    return prisma.user.create({ data: { email, passwordHash, fullName } });
  },
  findByEmail(email: string) {
    return prisma.user.findUnique({ where: { email } });
  },
  findById(id: string) {
    return prisma.user.findUniqueOrThrow({ where: { id } });
  },
  findProfile(id: string) {
    return prisma.user.findUnique({ where: { id }, select: profileSelect });
  },
  findProfileOrThrow(id: string) {
    return prisma.user.findUniqueOrThrow({ where: { id }, select: profileSelect });
  },
  updatePassword(id: string, passwordHash: string) {
    return prisma.user.update({ where: { id }, data: { passwordHash } });
  },
  updateProfile(
    id: string,
    data: {
      fullName?: string;
      avatarUrl?: string | null;
      headline?: string | null;
      skills?: string[];
      bio?: string | null;
    },
  ) {
    return prisma.user.update({ where: { id }, data, select: profileSelect });
  },
  isUniqueViolation(error: unknown) {
    return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
  },
};
