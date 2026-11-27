const { z } = require('zod');

const FINANCE_TYPES = ['EXPENSE', 'INCOME', 'EXPENSE_PENDING', 'INCOME_PENDING', 'LENT', 'BORROWED', 'TRANSFER'];
const FINANCE_STATUS = ['CONFIRMED', 'PENDING', 'SETTLED', 'CANCELLED'];

const createMovementSchema = z.object({
  type: z.enum(FINANCE_TYPES),
  amount: z.number().positive().max(1e15),
  currency: z.string().trim().min(2).max(8).optional(),
  description: z.string().max(500).optional(),
  counterparty: z.string().max(200).optional(),
  category: z.string().max(80).optional(),
  occurredAt: z.string().datetime({ offset: true }).optional(),
  dueAt: z.string().datetime({ offset: true }).optional(),
  installments: z.number().int().min(1).max(600).optional(),
  reference: z.string().max(120).optional(),
  bank: z.string().max(120).optional()
});

const updateMovementSchema = z.object({
  type: z.enum(FINANCE_TYPES).optional(),
  amount: z.number().positive().max(1e15).optional(),
  currency: z.string().trim().min(2).max(8).optional(),
  description: z.string().max(500).nullable().optional(),
  counterparty: z.string().max(200).nullable().optional(),
  category: z.string().max(80).nullable().optional(),
  occurredAt: z.string().datetime({ offset: true }).optional(),
  dueAt: z.string().datetime({ offset: true }).nullable().optional(),
  installments: z.number().int().min(1).max(600).nullable().optional(),
  status: z.enum(FINANCE_STATUS).optional(),
  reference: z.string().max(120).nullable().optional(),
  bank: z.string().max(120).nullable().optional()
}).refine((d) => Object.keys(d).length > 0, { message: 'No hay cambios para aplicar' });

module.exports = { createMovementSchema, updateMovementSchema, FINANCE_TYPES, FINANCE_STATUS };
