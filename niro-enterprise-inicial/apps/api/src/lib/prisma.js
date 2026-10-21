const { PrismaClient } = require(process.env.PRISMA_CLIENT_PATH || '@prisma/client');

// Cualquier escritura en usuarios u organizaciones vacía las cachés cortas de sesión (lib/authCache.js):
// desactivar a alguien o cambiarle el rol o los permisos se aplica en el acto, no cuando vence la caché.
const WRITES = new Set(['create', 'createMany', 'createManyAndReturn', 'update', 'updateMany', 'updateManyAndReturn', 'upsert', 'delete', 'deleteMany']);
const invalidateOnWrite = {
  async $allOperations({ operation, args, query }) {
    const result = await query(args);
    if (WRITES.has(operation)) require('./authCache').clearAll();
    return result;
  }
};

const prisma = new PrismaClient().$extends({ query: { user: invalidateOnWrite, organization: invalidateOnWrite } });

module.exports = { prisma };
