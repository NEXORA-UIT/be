import { PrismaClient } from '@prisma/client';

const email = process.argv[2]?.trim().toLowerCase();

if (!email) {
  console.error('Usage: pnpm db:promote-admin <user-email>');
  process.exit(1);
}

const prisma = new PrismaClient();

try {
  const user = await prisma.user.findUnique({ where: { email } });
  if (!user) {
    console.error(`User not found for email: ${email}`);
    process.exit(1);
  }

  const updated = await prisma.user.update({
    where: { id: user.id },
    data: { systemRole: 'SYSTEM_ADMIN' },
    select: { id: true, email: true, fullName: true, systemRole: true },
  });

  console.log(`Promoted ${updated.email} (${updated.fullName}) to ${updated.systemRole}`);
} finally {
  await prisma.$disconnect();
}
