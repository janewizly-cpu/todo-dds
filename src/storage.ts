import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { demoData } from './demoData';
import {
  Account,
  AppData,
  AppProfile,
  BusinessDirection,
  Category,
  Counterparty,
  Debt,
  Operation,
  PlannedPayment,
  RecurringExpense,
  SessionUser,
} from './types';

const STORAGE_KEY = 'todo-dds-app-data-v2';
const SUPABASE_URL = import.meta.env.VITE_SUPABASE_URL as string | undefined;
const SUPABASE_ANON_KEY = import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined;

export const hasSupabaseConfig = Boolean(SUPABASE_URL && SUPABASE_ANON_KEY);

export const supabase: SupabaseClient | null = hasSupabaseConfig
  ? createClient(SUPABASE_URL!, SUPABASE_ANON_KEY!)
  : null;

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value));
}

function safeGetLocalData(): AppData {
  const raw = localStorage.getItem(STORAGE_KEY);
  if (!raw) {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(demoData));
    return clone(demoData);
  }
  try {
    const parsed = JSON.parse(raw) as Partial<AppData>;
    return {
      ...clone(demoData),
      ...parsed,
      plannedPayments: parsed.plannedPayments ?? clone(demoData.plannedPayments),
      recurringExpenses: parsed.recurringExpenses ?? clone(demoData.recurringExpenses),
    } as AppData;
  } catch {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(demoData));
    return clone(demoData);
  }
}

function safeSetLocalData(data: AppData) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
}

export async function loginWithEmail(email: string, password: string): Promise<SessionUser> {
  if (!hasSupabaseConfig || !supabase) {
    const map: Record<string, SessionUser> = {
      'admin@todo.local': { id: 'demo-admin', email: 'admin@todo.local', name: 'TODO Админ', role: 'admin' },
      'employee@todo.local': { id: 'demo-employee', email: 'employee@todo.local', name: 'TODO Сотрудник', role: 'employee' },
      'viewer@todo.local': { id: 'demo-viewer', email: 'viewer@todo.local', name: 'TODO Просмотр', role: 'viewer' },
    };
    const result = map[email.toLowerCase()] ?? map['admin@todo.local'];
    if (!password) throw new Error('Введите пароль. В демо-режиме подойдет любой непустой пароль.');
    localStorage.setItem('todo-dds-demo-user', JSON.stringify(result));
    return result;
  }

  const { data, error } = await supabase.auth.signInWithPassword({ email, password });
  if (error) throw error;
  const profile = await getCurrentProfile(data.user.id);
  return {
    id: data.user.id,
    email: data.user.email ?? email,
    name: profile?.name ?? data.user.email ?? 'Пользователь',
    role: profile?.role ?? 'viewer',
  };
}

export async function logout(): Promise<void> {
  localStorage.removeItem('todo-dds-demo-user');
  if (supabase) {
    await supabase.auth.signOut();
  }
}

export async function getSessionUser(): Promise<SessionUser | null> {
  if (!hasSupabaseConfig || !supabase) {
    const raw = localStorage.getItem('todo-dds-demo-user');
    return raw ? (JSON.parse(raw) as SessionUser) : null;
  }

  const {
    data: { session },
  } = await supabase.auth.getSession();

  if (!session?.user) return null;
  const profile = await getCurrentProfile(session.user.id);
  return {
    id: session.user.id,
    email: session.user.email ?? '',
    name: profile?.name ?? session.user.email ?? 'Пользователь',
    role: profile?.role ?? 'viewer',
  };
}

async function getCurrentProfile(userId: string): Promise<AppProfile | null> {
  if (!supabase) return null;
  const { data, error } = await supabase.from('profiles').select('*').eq('id', userId).maybeSingle();
  if (error) throw error;
  return data;
}

export async function loadData(): Promise<AppData> {
  if (!hasSupabaseConfig || !supabase) {
    return safeGetLocalData();
  }

  const [
    directions,
    accounts,
    categories,
    counterparties,
    profiles,
    operations,
    debts,
    plannedPayments,
    recurringExpenses,
  ] = await Promise.all([
    supabase.from('business_directions').select('*').order('name'),
    supabase.from('accounts').select('*').order('name'),
    supabase.from('categories').select('*').order('group_name').order('name'),
    supabase.from('counterparties').select('*').order('name'),
    supabase.from('profiles').select('*').order('name'),
    supabase.from('operations').select('*').order('operation_date', { ascending: false }).order('created_at', { ascending: false }),
    supabase.from('debts').select('*').order('issue_date', { ascending: false }),
    supabase.from('planned_payments').select('*').order('planned_date', { ascending: true }),
    supabase.from('recurring_expenses').select('*').order('next_due_date', { ascending: true }),
  ]);

  const errors = [directions, accounts, categories, counterparties, profiles, operations, debts, plannedPayments, recurringExpenses]
    .map((r) => r.error)
    .filter(Boolean);

  if (errors.length) {
    throw errors[0];
  }

  return {
    directions: directions.data as BusinessDirection[],
    accounts: accounts.data as Account[],
    categories: categories.data as Category[],
    counterparties: counterparties.data as Counterparty[],
    profiles: profiles.data as AppProfile[],
    operations: operations.data as Operation[],
    debts: debts.data as Debt[],
    plannedPayments: plannedPayments.data as PlannedPayment[],
    recurringExpenses: recurringExpenses.data as RecurringExpense[],
  };
}

function updateLocal(updater: (data: AppData) => AppData) {
  const current = safeGetLocalData();
  const updated = updater(clone(current));
  safeSetLocalData(updated);
}

function replaceById<T extends { id: string }>(items: T[], item: T) {
  const index = items.findIndex((entry) => entry.id === item.id);
  if (index === -1) return [item, ...items];
  const copy = [...items];
  copy[index] = item;
  return copy;
}

function removeById<T extends { id: string }>(items: T[], id: string) {
  return items.filter((entry) => entry.id !== id);
}

export async function saveEntity<T extends { id: string }>(table: keyof AppData, item: T): Promise<void> {
  if (!hasSupabaseConfig || !supabase) {
    updateLocal((data) => ({ ...data, [table]: replaceById(((data[table] as unknown) as T[]) ?? [], item) } as AppData));
    return;
  }

  const tableMap: Record<keyof AppData, string> = {
    directions: 'business_directions',
    accounts: 'accounts',
    categories: 'categories',
    counterparties: 'counterparties',
    profiles: 'profiles',
    operations: 'operations',
    debts: 'debts',
    plannedPayments: 'planned_payments',
    recurringExpenses: 'recurring_expenses',
  };
  const { error } = await supabase.from(tableMap[table]).upsert(item).select().single();
  if (error) throw error;
}

export async function deleteEntity(table: keyof AppData, id: string): Promise<void> {
  if (!hasSupabaseConfig || !supabase) {
    updateLocal((data) => ({ ...data, [table]: removeById(((data[table] as unknown) as { id: string }[]) ?? [], id) } as AppData));
    return;
  }

  const tableMap: Record<keyof AppData, string> = {
    directions: 'business_directions',
    accounts: 'accounts',
    categories: 'categories',
    counterparties: 'counterparties',
    profiles: 'profiles',
    operations: 'operations',
    debts: 'debts',
    plannedPayments: 'planned_payments',
    recurringExpenses: 'recurring_expenses',
  };

  const { error } = await supabase.from(tableMap[table]).delete().eq('id', id);
  if (error) throw error;
}
