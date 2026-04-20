import { FormEvent, ReactNode, useEffect, useMemo, useState } from 'react';
import { deleteEntity, getSessionUser, hasSupabaseConfig, loadData, loginWithEmail, logout, saveEntity } from './storage';
import {
  Account,
  AppData,
  BusinessDirection,
  Category,
  Counterparty,
  Debt,
  Operation,
  PlannedPayment,
  RecurringExpense,
  ReportSnapshot,
  SessionUser,
  UserRole,
} from './types';

const EMPTY_DATA: AppData = {
  directions: [],
  accounts: [],
  categories: [],
  counterparties: [],
  profiles: [],
  operations: [],
  debts: [],
  plannedPayments: [],
  recurringExpenses: [],
};

type TabKey = 'dashboard' | 'operations' | 'debts' | 'reports' | 'directories';

const TABS: { key: TabKey; label: string; description: string }[] = [
  { key: 'dashboard', label: 'Дашборд', description: 'Остатки, поток денег, риски' },
  { key: 'operations', label: 'Операции', description: 'Журнал и быстрый ввод' },
  { key: 'debts', label: 'Долги', description: 'Нам должны / мы должны' },
  { key: 'reports', label: 'Отчёты', description: 'Периодическая аналитика' },
  { key: 'directories', label: 'Справочники', description: 'Счета, статьи, контрагенты' },
];

const money = new Intl.NumberFormat('ru-RU', {
  style: 'currency',
  currency: 'RUB',
  maximumFractionDigits: 0,
});

const dateLabel = new Intl.DateTimeFormat('ru-RU');

const today = new Date().toISOString().slice(0, 10);
const startOfMonth = (() => {
  const d = new Date();
  d.setDate(1);
  return d.toISOString().slice(0, 10);
})();

function formatCurrency(value: number) {
  return money.format(Number.isFinite(value) ? value : 0);
}

function formatDate(value: string | null | undefined) {
  if (!value) return '—';
  return dateLabel.format(new Date(value));
}

function generateId(prefix: string) {
  return `${prefix}-${Math.random().toString(36).slice(2, 10)}`;
}

function cls(...items: Array<string | false | null | undefined>) {
  return items.filter(Boolean).join(' ');
}

function toDate(value: string) {
  return new Date(`${value}T00:00:00`);
}

function addDaysISO(value: string, days: number) {
  const d = toDate(value);
  d.setDate(d.getDate() + days);
  return d.toISOString().slice(0, 10);
}

function advanceRecurringDate(value: string, frequency: RecurringExpense['frequency']) {
  const d = toDate(value);
  if (frequency === 'weekly') d.setDate(d.getDate() + 7);
  if (frequency === 'monthly') d.setMonth(d.getMonth() + 1);
  if (frequency === 'quarterly') d.setMonth(d.getMonth() + 3);
  return d.toISOString().slice(0, 10);
}

function recurringFrequencyLabel(frequency: RecurringExpense['frequency']) {
  if (frequency === 'weekly') return 'Раз в неделю';
  if (frequency === 'quarterly') return 'Раз в квартал';
  return 'Раз в месяц';
}

function roleCanEdit(role: UserRole | undefined) {
  return role === 'admin' || role === 'employee';
}

function roleCanDelete(role: UserRole | undefined) {
  return role === 'admin';
}

function roleCanManageSettings(role: UserRole | undefined) {
  return role === 'admin';
}

function firstMatchingCategory(categories: Category[], type: Operation['type']) {
  if (type === 'income') return categories.find((category) => category.type !== 'expense')?.id ?? null;
  if (type === 'expense' || type === 'refund') return categories.find((category) => category.type !== 'income')?.id ?? null;
  return categories[0]?.id ?? null;
}

function signedOperationAmount(operation: Operation, debtMap: Map<string, Debt>): number {
  if (operation.status !== 'posted') return 0;
  switch (operation.type) {
    case 'income':
      return operation.amount;
    case 'expense':
    case 'refund':
      return -operation.amount;
    case 'partial_payment': {
      const debt = operation.linked_debt_id ? debtMap.get(operation.linked_debt_id) : null;
      return debt?.type === 'owed_to_us' ? operation.amount : -operation.amount;
    }
    default:
      return 0;
  }
}

function computeAccountBalances(data: AppData) {
  const debtMap = new Map(data.debts.map((debt) => [debt.id, debt]));
  const balances = new Map<string, number>();

  data.accounts.forEach((account) => {
    balances.set(account.id, Number(account.opening_balance || 0));
  });

  data.operations.forEach((operation) => {
    if (operation.status !== 'posted') return;
    const current = balances.get(operation.account_id) ?? 0;

    if (operation.type === 'transfer') {
      balances.set(operation.account_id, current - operation.amount);
      if (operation.to_account_id) {
        balances.set(operation.to_account_id, (balances.get(operation.to_account_id) ?? 0) + operation.amount);
      }
      return;
    }

    balances.set(operation.account_id, current + signedOperationAmount(operation, debtMap));
  });

  return balances;
}

function computeTotalBalance(data: AppData) {
  const balances = computeAccountBalances(data);
  return [...balances.values()].reduce((sum, value) => sum + value, 0);
}

function computeBalanceAtDate(data: AppData, date: string) {
  const debtMap = new Map(data.debts.map((debt) => [debt.id, debt]));
  const balances = new Map<string, number>();
  data.accounts.forEach((account) => balances.set(account.id, Number(account.opening_balance || 0)));

  data.operations
    .filter((operation) => operation.operation_date <= date)
    .forEach((operation) => {
      if (operation.status !== 'posted') return;
      const current = balances.get(operation.account_id) ?? 0;
      if (operation.type === 'transfer') {
        balances.set(operation.account_id, current - operation.amount);
        if (operation.to_account_id) {
          balances.set(operation.to_account_id, (balances.get(operation.to_account_id) ?? 0) + operation.amount);
        }
        return;
      }
      balances.set(operation.account_id, current + signedOperationAmount(operation, debtMap));
    });

  return [...balances.values()].reduce((sum, value) => sum + value, 0);
}

function computeDirectionBalance(data: AppData, directionId: string) {
  const balances = computeAccountBalances(data);
  const accountIds = new Set(data.accounts.filter((account) => account.linked_direction_id === directionId).map((account) => account.id));
  let total = 0;
  data.accounts.forEach((account) => {
    if (account.linked_direction_id === directionId) {
      total += balances.get(account.id) ?? 0;
    }
  });

  const transferCrossAdjustments = data.operations.filter(
    (op) => op.status === 'posted' && op.type === 'transfer' && op.direction_id === directionId,
  );

  transferCrossAdjustments.forEach((op) => {
    const fromInside = accountIds.has(op.account_id);
    const toInside = op.to_account_id ? accountIds.has(op.to_account_id) : false;
    if (!fromInside && toInside) total += op.amount;
    if (fromInside && !toInside) total -= op.amount;
  });

  return total;
}

function computePeriodReport(data: AppData, from: string, to: string): ReportSnapshot {
  const dayBefore = new Date(`${from}T00:00:00`);
  dayBefore.setDate(dayBefore.getDate() - 1);
  const openingBalance = computeBalanceAtDate(data, dayBefore.toISOString().slice(0, 10));

  const periodOps = data.operations.filter(
    (operation) => operation.status === 'posted' && operation.operation_date >= from && operation.operation_date <= to,
  );

  const debtMap = new Map(data.debts.map((debt) => [debt.id, debt]));
  const income = periodOps
    .filter((operation) => {
      if (operation.type === 'income') return true;
      if (operation.type === 'partial_payment') return debtMap.get(operation.linked_debt_id || '')?.type === 'owed_to_us';
      return false;
    })
    .reduce((sum, operation) => sum + operation.amount, 0);

  const expense = periodOps
    .filter((operation) => {
      if (operation.type === 'expense' || operation.type === 'refund') return true;
      if (operation.type === 'partial_payment') return debtMap.get(operation.linked_debt_id || '')?.type === 'we_owe';
      return false;
    })
    .reduce((sum, operation) => sum + operation.amount, 0);

  const closingBalance = computeBalanceAtDate(data, to);

  return {
    openingBalance,
    closingBalance,
    income,
    expense,
    netFlow: income - expense,
  };
}

function calculateCashGap(data: AppData, horizonDays: number) {
  const currentBalance = computeTotalBalance(data);
  const limitDate = new Date();
  limitDate.setDate(limitDate.getDate() + horizonDays);
  const threshold = limitDate.toISOString().slice(0, 10);

  const planned = data.plannedPayments
    .filter((payment) => payment.status === 'planned' && payment.planned_date <= threshold)
    .reduce((sum, payment) => sum + payment.amount, 0);

  const recurringProjected = data.recurringExpenses
    .filter((item) => item.is_active)
    .reduce((sum, item) => {
      if (item.next_due_date > threshold) return sum;
      const alreadyPlanned = data.plannedPayments.some(
        (payment) =>
          payment.status === 'planned' &&
          payment.recurring_expense_id === item.id &&
          payment.planned_date === item.next_due_date,
      );
      return sum + (alreadyPlanned ? 0 : item.amount);
    }, 0);

  const weOwe = data.debts
    .filter((debt) => debt.type === 'we_owe' && debt.status !== 'closed' && (debt.due_date ?? '9999-12-31') <= threshold)
    .reduce((sum, debt) => sum + debt.remaining_amount, 0);

  return currentBalance - planned - recurringProjected - weOwe;
}

function countByType(data: AppData) {
  const debtMap = new Map(data.debts.map((debt) => [debt.id, debt]));
  const totals = {
    income: 0,
    expense: 0,
    refund: 0,
  };

  data.operations.forEach((operation) => {
    if (operation.status !== 'posted') return;
    if (operation.type === 'income') totals.income += operation.amount;
    if (operation.type === 'expense') totals.expense += operation.amount;
    if (operation.type === 'refund') totals.refund += operation.amount;
    if (operation.type === 'partial_payment') {
      const debt = debtMap.get(operation.linked_debt_id || '');
      if (debt?.type === 'owed_to_us') totals.income += operation.amount;
      if (debt?.type === 'we_owe') totals.expense += operation.amount;
    }
  });

  return totals;
}

function App() {
  const [sessionUser, setSessionUser] = useState<SessionUser | null>(null);
  const [data, setData] = useState<AppData>(EMPTY_DATA);
  const [activeTab, setActiveTab] = useState<TabKey>('dashboard');
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [loginEmail, setLoginEmail] = useState(hasSupabaseConfig ? '' : 'admin@todo.local');
  const [loginPassword, setLoginPassword] = useState(hasSupabaseConfig ? '' : 'todo123');
  const [journalFilters, setJournalFilters] = useState({
    from: startOfMonth,
    to: today,
    directionId: 'all',
    accountId: 'all',
    type: 'all',
    categoryId: 'all',
    counterpartyId: 'all',
    status: 'all',
    responsible: '',
  });
  const [reportFilters, setReportFilters] = useState({ from: startOfMonth, to: today, directionId: 'all' });
  const [showOperationModal, setShowOperationModal] = useState(false);
  const [showDebtModal, setShowDebtModal] = useState(false);
  const [showPlannedModal, setShowPlannedModal] = useState(false);
  const [showRecurringModal, setShowRecurringModal] = useState(false);
  const [editingOperation, setEditingOperation] = useState<Operation | null>(null);
  const [newOperationType, setNewOperationType] = useState<Operation['type']>('income');
  const [editingDebt, setEditingDebt] = useState<Debt | null>(null);
  const [editingPlan, setEditingPlan] = useState<PlannedPayment | null>(null);
  const [editingRecurring, setEditingRecurring] = useState<RecurringExpense | null>(null);
  const [debtPaymentTarget, setDebtPaymentTarget] = useState<Debt | null>(null);
  const [paymentAmount, setPaymentAmount] = useState('');
  const [paymentAccountId, setPaymentAccountId] = useState('');
  const [paymentComment, setPaymentComment] = useState('');

  async function refreshData() {
    setIsLoading(true);
    setError(null);
    try {
      const loaded = await loadData();
      setData(loaded);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось загрузить данные.');
    } finally {
      setIsLoading(false);
    }
  }

  useEffect(() => {
    (async () => {
      setIsLoading(true);
      try {
        const user = await getSessionUser();
        if (user) {
          setSessionUser(user);
          const loaded = await loadData();
          setData(loaded);
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Не удалось запустить приложение.');
      } finally {
        setIsLoading(false);
      }
    })();
  }, []);

  const maps = useMemo(() => {
    const directionMap = new Map(data.directions.map((item) => [item.id, item]));
    const accountMap = new Map(data.accounts.map((item) => [item.id, item]));
    const categoryMap = new Map(data.categories.map((item) => [item.id, item]));
    const counterpartyMap = new Map(data.counterparties.map((item) => [item.id, item]));
    const debtMap = new Map(data.debts.map((item) => [item.id, item]));
    return { directionMap, accountMap, categoryMap, counterpartyMap, debtMap };
  }, [data]);

  const accountBalances = useMemo(() => computeAccountBalances(data), [data]);
  const totalBalance = useMemo(() => computeTotalBalance(data), [data]);
  const directionBalances = useMemo(
    () => data.directions.map((direction) => ({ ...direction, balance: computeDirectionBalance(data, direction.id) })),
    [data],
  );
  const currentMonthTotals = useMemo(() => computePeriodReport(data, startOfMonth, today), [data]);
  const reportTotals = useMemo(() => computePeriodReport(data, reportFilters.from, reportFilters.to), [data, reportFilters]);
  const operationTypeTotals = useMemo(() => countByType(data), [data]);

  const filteredOperations = useMemo(() => {
    return data.operations.filter((operation) => {
      if (operation.operation_date < journalFilters.from || operation.operation_date > journalFilters.to) return false;
      if (journalFilters.directionId !== 'all' && operation.direction_id !== journalFilters.directionId) return false;
      if (journalFilters.accountId !== 'all' && operation.account_id !== journalFilters.accountId && operation.to_account_id !== journalFilters.accountId) return false;
      if (journalFilters.type !== 'all' && operation.type !== journalFilters.type) return false;
      if (journalFilters.categoryId !== 'all' && operation.category_id !== journalFilters.categoryId) return false;
      if (journalFilters.counterpartyId !== 'all' && operation.counterparty_id !== journalFilters.counterpartyId) return false;
      if (journalFilters.status !== 'all' && operation.status !== journalFilters.status) return false;
      if (journalFilters.responsible && !operation.responsible_name.toLowerCase().includes(journalFilters.responsible.toLowerCase())) return false;
      return true;
    });
  }, [data.operations, journalFilters]);

  const reportOperations = useMemo(() => {
    return data.operations.filter((operation) => {
      if (operation.operation_date < reportFilters.from || operation.operation_date > reportFilters.to) return false;
      if (reportFilters.directionId !== 'all' && operation.direction_id !== reportFilters.directionId) return false;
      return operation.status === 'posted';
    });
  }, [data.operations, reportFilters]);

  const cashGap = {
    days7: calculateCashGap(data, 7),
    days14: calculateCashGap(data, 14),
    days30: calculateCashGap(data, 30),
  };

  const canEdit = roleCanEdit(sessionUser?.role);
  const canDelete = roleCanDelete(sessionUser?.role);
  const canManageSettings = roleCanManageSettings(sessionUser?.role);

  async function handleLogin(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const user = await loginWithEmail(loginEmail, loginPassword);
      setSessionUser(user);
      const loaded = await loadData();
      setData(loaded);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось войти.');
    } finally {
      setBusy(false);
    }
  }

  async function handleLogout() {
    setBusy(true);
    try {
      await logout();
      setSessionUser(null);
      setData(EMPTY_DATA);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось выйти из системы.');
    } finally {
      setBusy(false);
    }
  }

  async function persistOperation(operation: Operation) {
    setBusy(true);
    setError(null);
    try {
      await saveEntity('operations', operation);
      await refreshData();
      setShowOperationModal(false);
      setEditingOperation(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось сохранить операцию.');
    } finally {
      setBusy(false);
    }
  }

  async function persistDebt(debt: Debt) {
    setBusy(true);
    setError(null);
    try {
      await saveEntity('debts', debt);
      await refreshData();
      setShowDebtModal(false);
      setEditingDebt(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось сохранить долг.');
    } finally {
      setBusy(false);
    }
  }

  async function persistPlannedPayment(payment: PlannedPayment) {
    setBusy(true);
    setError(null);
    try {
      await saveEntity('plannedPayments', payment);
      await refreshData();
      setShowPlannedModal(false);
      setEditingPlan(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось сохранить плановый платеж.');
    } finally {
      setBusy(false);
    }
  }

  async function persistRecurringExpense(item: RecurringExpense) {
    setBusy(true);
    setError(null);
    try {
      await saveEntity('recurringExpenses', item);
      await refreshData();
      setShowRecurringModal(false);
      setEditingRecurring(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось сохранить регулярный расход.');
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteOperation(id: string) {
    if (!canDelete) return;
    const confirmed = window.confirm('Удалить операцию?');
    if (!confirmed) return;

    setBusy(true);
    try {
      await deleteEntity('operations', id);
      await refreshData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось удалить операцию.');
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteDebt(id: string) {
    if (!canDelete) return;
    const confirmed = window.confirm('Удалить запись по долгу?');
    if (!confirmed) return;

    setBusy(true);
    try {
      await deleteEntity('debts', id);
      await refreshData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось удалить долг.');
    } finally {
      setBusy(false);
    }
  }

  async function handleDeletePlan(id: string) {
    if (!canDelete) return;
    const confirmed = window.confirm('Удалить плановый платеж?');
    if (!confirmed) return;

    setBusy(true);
    try {
      await deleteEntity('plannedPayments', id);
      await refreshData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось удалить плановый платеж.');
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteRecurringExpense(id: string) {
    if (!canDelete) return;

    const hasLinkedPlans = data.plannedPayments.some((item) => item.recurring_expense_id === id);
    if (hasLinkedPlans) {
      setError('Нельзя удалить регулярный расход, пока по нему уже созданы плановые платежи. Сначала удалите связанные планы.');
      return;
    }

    if (!window.confirm('Удалить регулярный расход?')) return;

    setBusy(true);
    try {
      await deleteEntity('recurringExpenses', id);
      await refreshData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось удалить регулярный расход.');
    } finally {
      setBusy(false);
    }
  }

  async function generatePlannedPaymentFromRecurring(item: RecurringExpense) {
    const duplicate = data.plannedPayments.some(
      (plan) => plan.status === 'planned' && plan.recurring_expense_id === item.id && plan.planned_date === item.next_due_date,
    );

    if (duplicate) {
      setError('На ближайшую дату по этому регулярному расходу уже создан плановый платеж.');
      return;
    }

    const plan: PlannedPayment = {
      id: generateId('plan'),
      planned_date: item.next_due_date,
      direction_id: item.direction_id,
      account_id: item.account_id,
      category_id: item.category_id,
      counterparty_id: item.counterparty_id,
      recurring_expense_id: item.id,
      amount: item.amount,
      comment: item.comment || item.name,
      status: 'planned',
    };

    const updatedRecurring: RecurringExpense = {
      ...item,
      next_due_date: advanceRecurringDate(item.next_due_date, item.frequency),
    };

    setBusy(true);
    setError(null);
    try {
      await saveEntity('plannedPayments', plan);
      await saveEntity('recurringExpenses', updatedRecurring);
      await refreshData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось сформировать плановый платеж из регулярного расхода.');
    } finally {
      setBusy(false);
    }
  }

  async function generateRecurringHorizon(days: number) {
    const threshold = addDaysISO(today, days);
    const dueItems = data.recurringExpenses.filter((item) => item.is_active && item.next_due_date <= threshold);

    if (!dueItems.length) {
      setError(`На ближайшие ${days} дней новых регулярных расходов нет.`);
      return;
    }

    setBusy(true);
    setError(null);
    try {
      for (const item of dueItems) {
        let current = { ...item };
        while (current.is_active && current.next_due_date <= threshold) {
          const duplicate = data.plannedPayments.some(
            (plan) => plan.status === 'planned' && plan.recurring_expense_id === current.id && plan.planned_date === current.next_due_date,
          );
          if (!duplicate) {
            await saveEntity('plannedPayments', {
              id: generateId('plan'),
              planned_date: current.next_due_date,
              direction_id: current.direction_id,
              account_id: current.account_id,
              category_id: current.category_id,
              counterparty_id: current.counterparty_id,
              recurring_expense_id: current.id,
              amount: current.amount,
              comment: current.comment || current.name,
              status: 'planned',
            });
          }
          current = { ...current, next_due_date: advanceRecurringDate(current.next_due_date, current.frequency) };
        }
        await saveEntity('recurringExpenses', current);
      }
      await refreshData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось сформировать плановые платежи по регулярным расходам.');
    } finally {
      setBusy(false);
    }
  }

  async function handleDebtPaymentSubmit(event: FormEvent) {
    event.preventDefault();
    if (!debtPaymentTarget) return;

    const amount = Number(paymentAmount);
    if (!amount || amount <= 0) {
      setError('Сумма оплаты должна быть больше нуля.');
      return;
    }
    if (amount > debtPaymentTarget.remaining_amount) {
      setError('Сумма оплаты не может быть больше остатка долга.');
      return;
    }

    const remaining = Number((debtPaymentTarget.remaining_amount - amount).toFixed(2));
    const updatedDebt: Debt = {
      ...debtPaymentTarget,
      remaining_amount: remaining,
      status: remaining === 0 ? 'closed' : 'partial',
    };

    const paymentOperation: Operation = {
      id: generateId('op'),
      operation_date: today,
      created_at: new Date().toISOString(),
      type: 'partial_payment',
      direction_id: debtPaymentTarget.direction_id,
      account_id: paymentAccountId,
      to_account_id: null,
      category_id: data.categories.find((category) => category.name.toLowerCase().includes('долг'))?.id ?? null,
      counterparty_id: debtPaymentTarget.counterparty_id,
      amount,
      comment: paymentComment || 'Частичная оплата долга',
      responsible_name: sessionUser?.name ?? 'Сотрудник',
      status: 'posted',
      is_system_linked: true,
      related_operation_id: null,
      linked_debt_id: debtPaymentTarget.id,
    };

    setBusy(true);
    setError(null);
    try {
      await saveEntity('debts', updatedDebt);
      await saveEntity('operations', paymentOperation);
      await refreshData();
      setDebtPaymentTarget(null);
      setPaymentAmount('');
      setPaymentAccountId('');
      setPaymentComment('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось провести оплату долга.');
    } finally {
      setBusy(false);
    }
  }

  async function saveDirection(direction: BusinessDirection) {
    setBusy(true);
    setError(null);
    try {
      await saveEntity('directions', direction);
      await refreshData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось сохранить направление.');
    } finally {
      setBusy(false);
    }
  }

  async function saveAccount(account: Account) {
    setBusy(true);
    setError(null);
    try {
      await saveEntity('accounts', account);
      await refreshData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось сохранить счет.');
    } finally {
      setBusy(false);
    }
  }

  async function saveCategory(category: Category) {
    setBusy(true);
    setError(null);
    try {
      await saveEntity('categories', category);
      await refreshData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось сохранить статью ДДС.');
    } finally {
      setBusy(false);
    }
  }

  async function saveCounterparty(counterparty: Counterparty) {
    setBusy(true);
    setError(null);
    try {
      await saveEntity('counterparties', counterparty);
      await refreshData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось сохранить контрагента.');
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteDirection(id: string) {
    if (!canManageSettings) return;

    const hasLinks =
      data.accounts.some((item) => item.linked_direction_id === id) ||
      data.operations.some((item) => item.direction_id === id) ||
      data.debts.some((item) => item.direction_id === id) ||
      data.plannedPayments.some((item) => item.direction_id === id) ||
      data.recurringExpenses.some((item) => item.direction_id === id);

    if (hasLinks) {
      setError('Нельзя удалить направление, пока оно используется в счетах, операциях, долгах, плановых или регулярных платежах.');
      return;
    }

    if (!window.confirm('Удалить направление бизнеса?')) return;

    setBusy(true);
    setError(null);
    try {
      await deleteEntity('directions', id);
      await refreshData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось удалить направление.');
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteAccount(id: string) {
    if (!canManageSettings) return;

    const hasLinks =
      data.operations.some((item) => item.account_id === id || item.to_account_id === id) ||
      data.plannedPayments.some((item) => item.account_id === id) ||
      data.recurringExpenses.some((item) => item.account_id === id);

    if (hasLinks) {
      setError('Нельзя удалить счет, пока он участвует в операциях, плановых или регулярных платежах.');
      return;
    }

    if (!window.confirm('Удалить счет / кассу?')) return;

    setBusy(true);
    setError(null);
    try {
      await deleteEntity('accounts', id);
      await refreshData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось удалить счет.');
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteCategory(id: string) {
    if (!canManageSettings) return;

    const hasLinks =
      data.operations.some((item) => item.category_id === id) ||
      data.plannedPayments.some((item) => item.category_id === id) ||
      data.recurringExpenses.some((item) => item.category_id === id);

    if (hasLinks) {
      setError('Нельзя удалить статью ДДС, пока она используется в операциях, плановых или регулярных платежах.');
      return;
    }

    if (!window.confirm('Удалить статью ДДС?')) return;

    setBusy(true);
    setError(null);
    try {
      await deleteEntity('categories', id);
      await refreshData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось удалить статью ДДС.');
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteCounterparty(id: string) {
    if (!canManageSettings) return;

    const hasLinks =
      data.operations.some((item) => item.counterparty_id === id) ||
      data.debts.some((item) => item.counterparty_id === id) ||
      data.plannedPayments.some((item) => item.counterparty_id === id) ||
      data.recurringExpenses.some((item) => item.counterparty_id === id);

    if (hasLinks) {
      setError('Нельзя удалить контрагента, пока он используется в операциях, долгах, плановых или регулярных платежах.');
      return;
    }

    if (!window.confirm('Удалить контрагента?')) return;

    setBusy(true);
    setError(null);
    try {
      await deleteEntity('counterparties', id);
      await refreshData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось удалить контрагента.');
    } finally {
      setBusy(false);
    }
  }

  if (isLoading) {
    return <LoadingScreen />;
  }

  if (!sessionUser) {
    return (
      <div className="min-h-screen bg-zinc-100 p-6 text-zinc-900">
        <div className="mx-auto grid min-h-[calc(100vh-3rem)] max-w-6xl gap-6 lg:grid-cols-[1.15fr_0.85fr]">
          <div className="rounded-[32px] border border-zinc-200 bg-white p-8 shadow-[0_20px_80px_rgba(0,0,0,0.06)] lg:p-10">
            <div className="max-w-2xl space-y-6">
              <span className="inline-flex rounded-full border border-zinc-200 px-3 py-1 text-xs font-medium uppercase tracking-[0.2em] text-zinc-500">
                TODO • Управленческий ДДС
              </span>
              <div className="space-y-3">
                <h1 className="text-4xl font-semibold tracking-tight text-zinc-950 lg:text-5xl">Простой контроль денег по кассовому методу.</h1>
                <p className="max-w-xl text-base leading-7 text-zinc-600">
                  Этот MVP показывает реальные остатки по счетам, журнал операций, долги, плановые платежи и предупреждение о риске кассового
                  разрыва — без бухгалтерской перегруженности.
                </p>
              </div>
              <div className="grid gap-4 md:grid-cols-2">
                <FeatureCard title="Что уже есть" text="Дашборд, журнал операций, долги, отчеты, справочники и роли доступа." />
                <FeatureCard title="Как работает" text="Без Supabase запускается демо-режим. После подключения базы переходит в рабочий режим." />
                <FeatureCard title="Под кого сделано" text="Розница, интернет-магазин и студия печати внутри одной финансовой системы." />
                <FeatureCard title="Следующий шаг" text="Подключить Supabase, внести исходные данные и выдать логины сотрудникам." />
              </div>
            </div>
          </div>

          <div className="rounded-[32px] border border-zinc-200 bg-white p-8 shadow-[0_20px_80px_rgba(0,0,0,0.06)]">
            <div className="space-y-6">
              <div>
                <h2 className="text-2xl font-semibold text-zinc-950">Вход в систему</h2>
                <p className="mt-2 text-sm leading-6 text-zinc-600">
                  {hasSupabaseConfig
                    ? 'Войди через Supabase Auth по email и паролю.'
                    : 'Сейчас доступен демо-режим. Для входа используй admin@todo.local и любой непустой пароль.'}
                </p>
              </div>

              <form className="space-y-4" onSubmit={handleLogin}>
                <Field label="Email">
                  <input
                    className="input"
                    value={loginEmail}
                    onChange={(event) => setLoginEmail(event.target.value)}
                    placeholder="admin@todo.local"
                  />
                </Field>
                <Field label="Пароль">
                  <input
                    className="input"
                    type="password"
                    value={loginPassword}
                    onChange={(event) => setLoginPassword(event.target.value)}
                    placeholder="••••••••"
                  />
                </Field>
                <button
                  disabled={busy}
                  className="inline-flex w-full items-center justify-center rounded-2xl bg-zinc-950 px-4 py-3 text-sm font-medium text-white transition hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {busy ? 'Входим…' : 'Войти'}
                </button>
              </form>

              {error ? <Alert tone="danger">{error}</Alert> : null}

              <div className="rounded-2xl border border-zinc-200 bg-zinc-50 p-4 text-sm leading-6 text-zinc-600">
                <p className="font-medium text-zinc-900">Демо-роли:</p>
                <p>admin@todo.local — полный доступ</p>
                <p>employee@todo.local — создание и редактирование</p>
                <p>viewer@todo.local — только просмотр</p>
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-zinc-100 text-zinc-900">
      <div className="mx-auto flex min-h-screen max-w-[1600px] flex-col gap-6 p-4 lg:flex-row lg:p-6">
        <aside className="w-full rounded-[30px] border border-zinc-200 bg-white p-4 shadow-[0_20px_80px_rgba(0,0,0,0.05)] lg:w-[310px] lg:p-5">
          <div className="flex items-start justify-between gap-3">
            <div>
              <p className="text-xs font-medium uppercase tracking-[0.25em] text-zinc-500">TODO</p>
              <h1 className="mt-2 text-xl font-semibold text-zinc-950">Управленческий ДДС</h1>
              <p className="mt-2 text-sm leading-6 text-zinc-600">Реальные остатки, реальные движения, реальные обязательства.</p>
            </div>
            <span className="rounded-full border border-zinc-200 px-3 py-1 text-xs font-medium uppercase tracking-[0.18em] text-zinc-500">
              {hasSupabaseConfig ? 'Live' : 'Demo'}
            </span>
          </div>

          <div className="mt-6 rounded-3xl bg-zinc-950 p-4 text-white">
            <p className="text-sm text-zinc-300">Сейчас в системе</p>
            <p className="mt-2 text-3xl font-semibold tracking-tight">{formatCurrency(totalBalance)}</p>
            <div className="mt-4 flex flex-wrap gap-2">
              <Badge tone={sessionUser.role === 'admin' ? 'dark' : sessionUser.role === 'employee' ? 'soft' : 'light'}>
                Роль: {sessionUser.role}
              </Badge>
              <Badge tone="light">{sessionUser.name}</Badge>
            </div>
          </div>

          <nav className="mt-6 space-y-2">
            {TABS.map((tab) => (
              <button
                key={tab.key}
                onClick={() => setActiveTab(tab.key)}
                className={cls(
                  'w-full rounded-2xl px-4 py-3 text-left transition',
                  activeTab === tab.key ? 'bg-zinc-950 text-white' : 'bg-zinc-50 text-zinc-700 hover:bg-zinc-100',
                )}
              >
                <div className="font-medium">{tab.label}</div>
                <div className={cls('mt-1 text-xs leading-5', activeTab === tab.key ? 'text-zinc-300' : 'text-zinc-500')}>{tab.description}</div>
              </button>
            ))}
          </nav>

          <div className="mt-6 rounded-3xl border border-zinc-200 bg-zinc-50 p-4 text-sm leading-6 text-zinc-600">
            <p className="font-medium text-zinc-900">Подключение</p>
            <p className="mt-2">Для live-режима нужны URL и anon key Supabase, SQL-схема и первый админ-пользователь.</p>
          </div>

          <button
            onClick={handleLogout}
            disabled={busy}
            className="mt-6 inline-flex w-full items-center justify-center rounded-2xl border border-zinc-200 px-4 py-3 text-sm font-medium text-zinc-700 transition hover:bg-zinc-50 disabled:cursor-not-allowed disabled:opacity-60"
          >
            Выйти
          </button>
        </aside>

        <main className="flex-1 space-y-6">
          <header className="rounded-[30px] border border-zinc-200 bg-white p-5 shadow-[0_20px_80px_rgba(0,0,0,0.05)] lg:p-6">
            <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
              <div>
                <p className="text-sm text-zinc-500">Сегодня: {formatDate(today)}</p>
                <h2 className="mt-2 text-3xl font-semibold tracking-tight text-zinc-950">{TABS.find((tab) => tab.key === activeTab)?.label}</h2>
                <p className="mt-2 max-w-3xl text-sm leading-6 text-zinc-600">
                  {activeTab === 'dashboard' && 'Главный экран для ежедневного контроля: остатки, поток денег, долги и риск кассового разрыва.'}
                  {activeTab === 'operations' && 'Единый журнал всех операций с фильтрацией, быстрым вводом и редактированием.'}
                  {activeTab === 'debts' && 'Отдельный блок обязательств и задолженностей с частичной оплатой и закрытием.'}
                  {activeTab === 'reports' && 'Сводный отчет по периоду: остатки, приход, расход и чистый денежный поток.'}
                  {activeTab === 'directories' && 'Справочники направлений, счетов, статей ДДС и контрагентов.'}
                </p>
              </div>
              <div className="flex flex-wrap gap-3">
                {canEdit && activeTab === 'operations' ? (
                  <>
                    <button className="button-dark" onClick={() => { setEditingOperation(null); setNewOperationType('income'); setShowOperationModal(true); }}>
                      Быстрый приход
                    </button>
                    <button className="button-soft" onClick={() => { setEditingOperation(null); setNewOperationType('expense'); setShowOperationModal(true); }}>
                      Быстрый расход
                    </button>
                    <button className="button-soft" onClick={() => { setEditingOperation(null); setNewOperationType('transfer'); setShowOperationModal(true); }}>
                      Перевод
                    </button>
                  </>
                ) : null}
                {canEdit && activeTab === 'debts' ? (
                  <>
                    <button className="button-dark" onClick={() => { setEditingDebt(null); setShowDebtModal(true); }}>
                      Добавить долг
                    </button>
                    <button className="button-soft" onClick={() => { setEditingPlan(null); setShowPlannedModal(true); }}>
                      Плановый платеж
                    </button>
                    <button className="button-soft" onClick={() => { setEditingRecurring(null); setShowRecurringModal(true); }}>
                      Регулярный расход
                    </button>
                  </>
                ) : null}
              </div>
            </div>
            {error ? <div className="mt-4"><Alert tone="danger">{error}</Alert></div> : null}
          </header>

          {activeTab === 'dashboard' ? (
            <DashboardView
              totalBalance={totalBalance}
              accountBalances={accountBalances}
              data={data}
              currentMonthTotals={currentMonthTotals}
              directionBalances={directionBalances}
              cashGap={cashGap}
              operationTypeTotals={operationTypeTotals}
            />
          ) : null}

          {activeTab === 'operations' ? (
            <OperationsView
              filters={journalFilters}
              setFilters={setJournalFilters}
              operations={filteredOperations}
              data={data}
              maps={maps}
              onEdit={(operation) => { setEditingOperation(operation); setShowOperationModal(true); }}
              onDelete={handleDeleteOperation}
              canEdit={canEdit}
              canDelete={canDelete}
            />
          ) : null}

          {activeTab === 'debts' ? (
            <DebtsView
              data={data}
              maps={maps}
              canEdit={canEdit}
              canDelete={canDelete}
              onEditDebt={(debt) => { setEditingDebt(debt); setShowDebtModal(true); }}
              onDeleteDebt={handleDeleteDebt}
              onEditPlan={(payment) => { setEditingPlan(payment); setShowPlannedModal(true); }}
              onDeletePlan={handleDeletePlan}
              recurringExpenses={data.recurringExpenses}
              onEditRecurring={(item) => { setEditingRecurring(item); setShowRecurringModal(true); }}
              onDeleteRecurring={handleDeleteRecurringExpense}
              onGenerateRecurring={generatePlannedPaymentFromRecurring}
              onGenerateRecurringHorizon={generateRecurringHorizon}
              onOpenPayment={(debt) => {
                setDebtPaymentTarget(debt);
                setPaymentAmount(String(Math.min(debt.remaining_amount, debt.remaining_amount)));
                setPaymentAccountId(data.accounts[0]?.id ?? '');
                setPaymentComment('');
              }}
            />
          ) : null}

          {activeTab === 'reports' ? (
            <ReportsView
              filters={reportFilters}
              setFilters={setReportFilters}
              data={data}
              operations={reportOperations}
              maps={maps}
              reportTotals={reportTotals}
            />
          ) : null}

          {activeTab === 'directories' ? (
            <DirectoriesView
              data={data}
              canManageSettings={canManageSettings}
              onSaveDirection={saveDirection}
              onSaveAccount={saveAccount}
              onSaveCategory={saveCategory}
              onSaveCounterparty={saveCounterparty}
              onDeleteDirection={handleDeleteDirection}
              onDeleteAccount={handleDeleteAccount}
              onDeleteCategory={handleDeleteCategory}
              onDeleteCounterparty={handleDeleteCounterparty}
            />
          ) : null}
        </main>
      </div>

      {showOperationModal ? (
        <OperationModal
          operation={editingOperation}
          defaultType={newOperationType}
          directions={data.directions}
          accounts={data.accounts}
          categories={data.categories}
          counterparties={data.counterparties}
          currentUser={sessionUser}
          onClose={() => {
            setShowOperationModal(false);
            setEditingOperation(null);
          }}
          onSubmit={persistOperation}
        />
      ) : null}

      {showDebtModal ? (
        <DebtModal
          debt={editingDebt}
          directions={data.directions}
          counterparties={data.counterparties}
          onClose={() => {
            setShowDebtModal(false);
            setEditingDebt(null);
          }}
          onSubmit={persistDebt}
        />
      ) : null}

      {showPlannedModal ? (
        <PlannedPaymentModal
          payment={editingPlan}
          directions={data.directions}
          accounts={data.accounts}
          categories={data.categories}
          counterparties={data.counterparties}
          onClose={() => {
            setShowPlannedModal(false);
            setEditingPlan(null);
          }}
          onSubmit={persistPlannedPayment}
        />
      ) : null}

      {showRecurringModal ? (
        <RecurringExpenseModal
          item={editingRecurring}
          directions={data.directions}
          accounts={data.accounts}
          categories={data.categories}
          counterparties={data.counterparties}
          onClose={() => {
            setShowRecurringModal(false);
            setEditingRecurring(null);
          }}
          onSubmit={persistRecurringExpense}
        />
      ) : null}

      {debtPaymentTarget ? (
        <ModalShell title="Провести частичную оплату" subtitle="Фактическая оплата уменьшит остаток долга и создаст связанную операцию." onClose={() => setDebtPaymentTarget(null)}>
          <form className="space-y-4" onSubmit={handleDebtPaymentSubmit}>
            <Field label="Контрагент">
              <input className="input" value={maps.counterpartyMap.get(debtPaymentTarget.counterparty_id)?.name ?? ''} disabled />
            </Field>
            <div className="grid gap-4 md:grid-cols-2">
              <Field label="Остаток долга">
                <input className="input" value={formatCurrency(debtPaymentTarget.remaining_amount)} disabled />
              </Field>
              <Field label="Сумма оплаты">
                <input className="input" type="number" min="0" step="0.01" value={paymentAmount} onChange={(e) => setPaymentAmount(e.target.value)} />
              </Field>
            </div>
            <Field label="Счет / касса">
              <select className="input" value={paymentAccountId} onChange={(e) => setPaymentAccountId(e.target.value)}>
                {data.accounts.map((account) => (
                  <option key={account.id} value={account.id}>
                    {account.name}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Комментарий">
              <textarea className="input min-h-28" value={paymentComment} onChange={(e) => setPaymentComment(e.target.value)} />
            </Field>
            <div className="flex justify-end gap-3 pt-2">
              <button type="button" className="button-soft" onClick={() => setDebtPaymentTarget(null)}>
                Отмена
              </button>
              <button type="submit" className="button-dark">
                Провести оплату
              </button>
            </div>
          </form>
        </ModalShell>
      ) : null}
    </div>
  );
}

function LoadingScreen() {
  return (
    <div className="flex min-h-screen items-center justify-center bg-zinc-100 p-6">
      <div className="rounded-[28px] border border-zinc-200 bg-white px-6 py-5 text-sm text-zinc-600 shadow-[0_20px_80px_rgba(0,0,0,0.06)]">Загружаем приложение…</div>
    </div>
  );
}

function FeatureCard({ title, text }: { title: string; text: string }) {
  return (
    <div className="rounded-3xl border border-zinc-200 bg-zinc-50 p-5">
      <h3 className="text-sm font-semibold text-zinc-950">{title}</h3>
      <p className="mt-2 text-sm leading-6 text-zinc-600">{text}</p>
    </div>
  );
}

function DashboardView({
  totalBalance,
  accountBalances,
  data,
  currentMonthTotals,
  directionBalances,
  cashGap,
  operationTypeTotals,
}: {
  totalBalance: number;
  accountBalances: Map<string, number>;
  data: AppData;
  currentMonthTotals: ReportSnapshot;
  directionBalances: Array<BusinessDirection & { balance: number }>;
  cashGap: { days7: number; days14: number; days30: number };
  operationTypeTotals: { income: number; expense: number; refund: number };
}) {
  const debtsToUs = data.debts.filter((debt) => debt.type === 'owed_to_us' && debt.status !== 'closed').reduce((sum, debt) => sum + debt.remaining_amount, 0);
  const debtsWeOwe = data.debts.filter((debt) => debt.type === 'we_owe' && debt.status !== 'closed').reduce((sum, debt) => sum + debt.remaining_amount, 0);
  const nearestPlans = [...data.plannedPayments].filter((item) => item.status === 'planned').sort((a, b) => a.planned_date.localeCompare(b.planned_date)).slice(0, 5);

  return (
    <div className="space-y-6">
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
        <MetricCard label="Общий остаток" value={formatCurrency(totalBalance)} hint="Сумма активных счетов и касс" />
        <MetricCard label="Приход за месяц" value={formatCurrency(currentMonthTotals.income)} hint="Фактически полученные деньги" />
        <MetricCard label="Расход за месяц" value={formatCurrency(currentMonthTotals.expense)} hint="Фактически списанные деньги" />
        <MetricCard label="Чистый поток" value={formatCurrency(currentMonthTotals.netFlow)} hint="Приход минус расход" />
      </div>

      <div className="grid gap-6 xl:grid-cols-[1.2fr_0.8fr]">
        <SectionCard title="Остатки по счетам" subtitle="Фактический доступный остаток по каждому месту хранения денег.">
          <div className="space-y-3">
            {data.accounts.map((account) => (
              <div key={account.id} className="flex items-center justify-between rounded-2xl border border-zinc-200 bg-zinc-50 px-4 py-3">
                <div>
                  <div className="font-medium text-zinc-950">{account.name}</div>
                  <div className="text-xs text-zinc-500">{account.type} · {data.directions.find((item) => item.id === account.linked_direction_id)?.name ?? 'Общий счет'}</div>
                </div>
                <div className="text-right">
                  <div className="font-semibold text-zinc-950">{formatCurrency(accountBalances.get(account.id) ?? 0)}</div>
                  <div className="text-xs text-zinc-500">начальный остаток {formatCurrency(account.opening_balance)}</div>
                </div>
              </div>
            ))}
          </div>
        </SectionCard>

        <SectionCard title="Кассовый разрыв" subtitle="Простой предупредительный индикатор на базе остатков, плановых платежей и ближайших долгов.">
          <div className="space-y-3">
            <CashGapRow label="Горизонт 7 дней" value={cashGap.days7} />
            <CashGapRow label="Горизонт 14 дней" value={cashGap.days14} />
            <CashGapRow label="Горизонт 30 дней" value={cashGap.days30} />
          </div>
        </SectionCard>
      </div>

      <div className="grid gap-6 xl:grid-cols-3">
        <SectionCard title="По направлениям" subtitle="Остаток денег по основным бизнес-направлениям.">
          <div className="space-y-3">
            {directionBalances.map((direction) => (
              <div key={direction.id} className="flex items-center justify-between rounded-2xl border border-zinc-200 px-4 py-3">
                <span className="font-medium text-zinc-900">{direction.name}</span>
                <span className="font-semibold text-zinc-950">{formatCurrency(direction.balance)}</span>
              </div>
            ))}
          </div>
        </SectionCard>

        <SectionCard title="Долги" subtitle="Отдельно от текущих денег, чтобы не искажать остатки.">
          <div className="space-y-4">
            <DebtStat label="Нам должны" value={debtsToUs} />
            <DebtStat label="Мы должны" value={debtsWeOwe} />
            <DebtStat label="Возвраты клиентам" value={operationTypeTotals.refund} />
          </div>
        </SectionCard>

        <SectionCard title="Ближайшие обязательства" subtitle="Платежи, которые уже видны впереди и требуют внимания.">
          <div className="space-y-3">
            {nearestPlans.length ? (
              nearestPlans.map((plan) => (
                <div key={plan.id} className="rounded-2xl border border-zinc-200 bg-zinc-50 p-4">
                  <div className="flex items-center justify-between gap-3">
                    <div>
                      <div className="font-medium text-zinc-950">{plan.comment || 'Плановый платеж'}</div>
                      <div className="text-xs text-zinc-500">{formatDate(plan.planned_date)}</div>
                    </div>
                    <div className="font-semibold text-zinc-950">{formatCurrency(plan.amount)}</div>
                  </div>
                </div>
              ))
            ) : (
              <EmptyState text="Пока нет ближайших плановых платежей." />
            )}
          </div>
        </SectionCard>
      </div>
    </div>
  );
}

function OperationsView({
  filters,
  setFilters,
  operations,
  data,
  maps,
  onEdit,
  onDelete,
  canEdit,
  canDelete,
}: {
  filters: {
    from: string;
    to: string;
    directionId: string;
    accountId: string;
    type: string;
    categoryId: string;
    counterpartyId: string;
    status: string;
    responsible: string;
  };
  setFilters: (value: {
    from: string;
    to: string;
    directionId: string;
    accountId: string;
    type: string;
    categoryId: string;
    counterpartyId: string;
    status: string;
    responsible: string;
  }) => void;
  operations: Operation[];
  data: AppData;
  maps: {
    directionMap: Map<string, BusinessDirection>;
    accountMap: Map<string, Account>;
    categoryMap: Map<string, Category>;
    counterpartyMap: Map<string, Counterparty>;
    debtMap: Map<string, Debt>;
  };
  onEdit: (operation: Operation) => void;
  onDelete: (id: string) => void;
  canEdit: boolean;
  canDelete: boolean;
}) {
  return (
    <div className="space-y-6">
      <SectionCard title="Фильтры журнала" subtitle="Быстрый поиск по периоду, направлению, счету, типу операции и ответственному.">
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-5">
          <Field label="С даты">
            <input className="input" type="date" value={filters.from} onChange={(e) => setFilters({ ...filters, from: e.target.value })} />
          </Field>
          <Field label="По дату">
            <input className="input" type="date" value={filters.to} onChange={(e) => setFilters({ ...filters, to: e.target.value })} />
          </Field>
          <Field label="Направление">
            <select className="input" value={filters.directionId} onChange={(e) => setFilters({ ...filters, directionId: e.target.value })}>
              <option value="all">Все</option>
              {data.directions.map((direction) => (
                <option key={direction.id} value={direction.id}>{direction.name}</option>
              ))}
            </select>
          </Field>
          <Field label="Счет / касса">
            <select className="input" value={filters.accountId} onChange={(e) => setFilters({ ...filters, accountId: e.target.value })}>
              <option value="all">Все</option>
              {data.accounts.map((account) => (
                <option key={account.id} value={account.id}>{account.name}</option>
              ))}
            </select>
          </Field>
          <Field label="Тип операции">
            <select className="input" value={filters.type} onChange={(e) => setFilters({ ...filters, type: e.target.value })}>
              <option value="all">Все</option>
              <option value="income">Приход</option>
              <option value="expense">Расход</option>
              <option value="transfer">Перевод</option>
              <option value="refund">Возврат клиенту</option>
              <option value="partial_payment">Частичная оплата</option>
            </select>
          </Field>
          <Field label="Статья ДДС">
            <select className="input" value={filters.categoryId} onChange={(e) => setFilters({ ...filters, categoryId: e.target.value })}>
              <option value="all">Все</option>
              {data.categories.map((category) => (
                <option key={category.id} value={category.id}>{category.name}</option>
              ))}
            </select>
          </Field>
          <Field label="Контрагент">
            <select className="input" value={filters.counterpartyId} onChange={(e) => setFilters({ ...filters, counterpartyId: e.target.value })}>
              <option value="all">Все</option>
              {data.counterparties.map((counterparty) => (
                <option key={counterparty.id} value={counterparty.id}>{counterparty.name}</option>
              ))}
            </select>
          </Field>
          <Field label="Статус">
            <select className="input" value={filters.status} onChange={(e) => setFilters({ ...filters, status: e.target.value })}>
              <option value="all">Все</option>
              <option value="posted">Проведено</option>
              <option value="draft">Черновик</option>
              <option value="cancelled">Отменено</option>
            </select>
          </Field>
          <Field label="Ответственный">
            <input className="input" value={filters.responsible} onChange={(e) => setFilters({ ...filters, responsible: e.target.value })} placeholder="Кто внес" />
          </Field>
        </div>
      </SectionCard>

      <SectionCard title="Журнал операций" subtitle={`Найдено записей: ${operations.length}`}>
        <div className="overflow-hidden rounded-3xl border border-zinc-200">
          <div className="overflow-x-auto">
            <table className="min-w-full divide-y divide-zinc-200 text-left text-sm">
              <thead className="bg-zinc-50 text-zinc-500">
                <tr>
                  {['Дата', 'Тип', 'Направление', 'Счет', 'Статья', 'Контрагент', 'Сумма', 'Комментарий', 'Ответственный', 'Статус', ''].map((title) => (
                    <th key={title} className="px-4 py-3 font-medium">{title}</th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-100 bg-white">
                {operations.length ? (
                  operations.map((operation) => (
                    <tr key={operation.id} className="align-top">
                      <td className="px-4 py-4 whitespace-nowrap text-zinc-600">{formatDate(operation.operation_date)}</td>
                      <td className="px-4 py-4"><OperationTypeBadge type={operation.type} /></td>
                      <td className="px-4 py-4 text-zinc-900">{maps.directionMap.get(operation.direction_id)?.name ?? '—'}</td>
                      <td className="px-4 py-4 text-zinc-900">
                        <div>{maps.accountMap.get(operation.account_id)?.name ?? '—'}</div>
                        {operation.to_account_id ? <div className="text-xs text-zinc-500">→ {maps.accountMap.get(operation.to_account_id)?.name ?? '—'}</div> : null}
                      </td>
                      <td className="px-4 py-4 text-zinc-600">{maps.categoryMap.get(operation.category_id || '')?.name ?? '—'}</td>
                      <td className="px-4 py-4 text-zinc-600">{maps.counterpartyMap.get(operation.counterparty_id || '')?.name ?? '—'}</td>
                      <td className="px-4 py-4 font-medium text-zinc-950 whitespace-nowrap">{formatCurrency(operation.amount)}</td>
                      <td className="px-4 py-4 text-zinc-600 min-w-[220px]">{operation.comment || '—'}</td>
                      <td className="px-4 py-4 text-zinc-600 whitespace-nowrap">{operation.responsible_name}</td>
                      <td className="px-4 py-4"><StatusBadge status={operation.status} /></td>
                      <td className="px-4 py-4">
                        <div className="flex flex-col gap-2">
                          {canEdit ? <button className="text-xs font-medium text-zinc-900" onClick={() => onEdit(operation)}>Редактировать</button> : null}
                          {canDelete ? <button className="text-xs font-medium text-red-600" onClick={() => onDelete(operation.id)}>Удалить</button> : null}
                        </div>
                      </td>
                    </tr>
                  ))
                ) : (
                  <tr>
                    <td className="px-4 py-10" colSpan={11}><EmptyState text="По выбранным фильтрам записей нет." /></td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      </SectionCard>
    </div>
  );
}

function DebtsView({
  data,
  maps,
  canEdit,
  canDelete,
  onEditDebt,
  onDeleteDebt,
  onEditPlan,
  onDeletePlan,
  recurringExpenses,
  onEditRecurring,
  onDeleteRecurring,
  onGenerateRecurring,
  onGenerateRecurringHorizon,
  onOpenPayment,
}: {
  data: AppData;
  maps: {
    directionMap: Map<string, BusinessDirection>;
    accountMap: Map<string, Account>;
    categoryMap: Map<string, Category>;
    counterpartyMap: Map<string, Counterparty>;
    debtMap: Map<string, Debt>;
  };
  canEdit: boolean;
  canDelete: boolean;
  onEditDebt: (debt: Debt) => void;
  onDeleteDebt: (id: string) => void;
  onEditPlan: (payment: PlannedPayment) => void;
  onDeletePlan: (id: string) => void;
  recurringExpenses: RecurringExpense[];
  onEditRecurring: (item: RecurringExpense) => void;
  onDeleteRecurring: (id: string) => void;
  onGenerateRecurring: (item: RecurringExpense) => void;
  onGenerateRecurringHorizon: (days: number) => void;
  onOpenPayment: (debt: Debt) => void;
}) {
  const debtsToUs = data.debts.filter((debt) => debt.type === 'owed_to_us');
  const debtsWeOwe = data.debts.filter((debt) => debt.type === 'we_owe');

  return (
    <div className="space-y-6">
      <div className="grid gap-6 xl:grid-cols-2">
        <SectionCard title="Нам должны" subtitle="Долги клиентов и дебиторская задолженность.">
          <div className="space-y-3">
            {debtsToUs.length ? debtsToUs.map((debt) => (
              <DebtRow key={debt.id} debt={debt} maps={maps} canEdit={canEdit} canDelete={canDelete} onEdit={onEditDebt} onDelete={onDeleteDebt} onOpenPayment={onOpenPayment} />
            )) : <EmptyState text="Нет долгов в нашу пользу." />}
          </div>
        </SectionCard>

        <SectionCard title="Мы должны" subtitle="Поставщики, аренда, подрядчики и другие обязательства.">
          <div className="space-y-3">
            {debtsWeOwe.length ? debtsWeOwe.map((debt) => (
              <DebtRow key={debt.id} debt={debt} maps={maps} canEdit={canEdit} canDelete={canDelete} onEdit={onEditDebt} onDelete={onDeleteDebt} onOpenPayment={onOpenPayment} />
            )) : <EmptyState text="Нет наших открытых долгов." />}
          </div>
        </SectionCard>
      </div>

      <SectionCard title="Регулярные расходы" subtitle="Шаблоны постоянных расходов: аренда, зарплата, реклама и другие повторяющиеся списания.">
        <div className="mb-4 flex flex-wrap gap-3">
          {canEdit ? (
            <>
              <button className="button-soft" onClick={() => onGenerateRecurringHorizon(30)}>Сформировать планы на 30 дней</button>
              <button className="button-soft" onClick={() => onGenerateRecurringHorizon(7)}>На ближайшие 7 дней</button>
            </>
          ) : null}
        </div>
        <div className="space-y-3">
          {recurringExpenses.length ? recurringExpenses.map((item) => {
            const linkedPlanExists = data.plannedPayments.some(
              (plan) => plan.status === 'planned' && plan.recurring_expense_id === item.id && plan.planned_date === item.next_due_date,
            );
            return (
              <div key={item.id} className="rounded-2xl border border-zinc-200 bg-white p-4">
                <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
                  <div className="space-y-1">
                    <div className="font-medium text-zinc-950">{item.name}</div>
                    <div className="text-sm text-zinc-600">
                      {maps.directionMap.get(item.direction_id)?.name ?? '—'} · {maps.accountMap.get(item.account_id || '')?.name ?? 'Без счета'}
                    </div>
                    <div className="text-xs text-zinc-500">
                      Следующая дата: {formatDate(item.next_due_date)} · {recurringFrequencyLabel(item.frequency)}
                    </div>
                    <div className="text-xs text-zinc-500">
                      {maps.categoryMap.get(item.category_id || '')?.name ?? 'Без статьи'}
                      {item.counterparty_id ? ` · ${maps.counterpartyMap.get(item.counterparty_id)?.name ?? '—'}` : ''}
                    </div>
                    {item.comment ? <div className="text-sm leading-6 text-zinc-600">{item.comment}</div> : null}
                  </div>
                  <div className="flex flex-col items-start gap-3 lg:items-end">
                    <div className="text-right">
                      <div className="text-lg font-semibold text-zinc-950">{formatCurrency(item.amount)}</div>
                      <div className="mt-1 flex justify-end gap-2">
                        <StatusBadge status={item.is_active ? 'planned' : 'cancelled'} />
                        {linkedPlanExists ? <Badge tone="soft">План уже создан</Badge> : null}
                      </div>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      {canEdit ? <button className="button-soft" onClick={() => onGenerateRecurring(item)}>Создать платеж</button> : null}
                      {canEdit ? <button className="button-soft" onClick={() => onEditRecurring(item)}>Редактировать</button> : null}
                      {canDelete ? <button className="button-danger" onClick={() => onDeleteRecurring(item.id)}>Удалить</button> : null}
                    </div>
                  </div>
                </div>
              </div>
            );
          }) : <EmptyState text="Регулярные расходы еще не заведены." />}
        </div>
      </SectionCard>

      <SectionCard title="Плановые платежи" subtitle="Отдельно от факта — участвуют в оценке кассового разрыва.">
        <div className="space-y-3">
          {data.plannedPayments.length ? data.plannedPayments.map((plan) => (
            <div key={plan.id} className="rounded-2xl border border-zinc-200 bg-white p-4">
              <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
                <div className="space-y-1">
                  <div className="font-medium text-zinc-950">{plan.comment || 'Плановый платеж'}</div>
                  <div className="text-sm text-zinc-600">{maps.directionMap.get(plan.direction_id)?.name ?? '—'} · {maps.accountMap.get(plan.account_id || '')?.name ?? 'Без счета'}</div>
                  <div className="text-xs text-zinc-500">{formatDate(plan.planned_date)} · {maps.categoryMap.get(plan.category_id || '')?.name ?? 'Без статьи'}</div>
                  {plan.recurring_expense_id ? <div className="text-xs text-zinc-500">Создано из регулярного расхода</div> : null}
                </div>
                <div className="flex items-start gap-4">
                  <div className="text-right">
                    <div className="font-semibold text-zinc-950">{formatCurrency(plan.amount)}</div>
                    <div className="mt-1"><StatusBadge status={plan.status} /></div>
                  </div>
                  {(canEdit || canDelete) ? (
                    <div className="flex flex-col gap-2 text-right text-xs">
                      {canEdit ? <button className="font-medium text-zinc-900" onClick={() => onEditPlan(plan)}>Редактировать</button> : null}
                      {canDelete ? <button className="font-medium text-red-600" onClick={() => onDeletePlan(plan.id)}>Удалить</button> : null}
                    </div>
                  ) : null}
                </div>
              </div>
            </div>
          )) : <EmptyState text="Плановые платежи еще не добавлены." />}
        </div>
      </SectionCard>
    </div>
  );
}

function ReportsView({
  filters,
  setFilters,
  data,
  operations,
  maps,
  reportTotals,
}: {
  filters: { from: string; to: string; directionId: string };
  setFilters: (value: { from: string; to: string; directionId: string }) => void;
  data: AppData;
  operations: Operation[];
  maps: {
    directionMap: Map<string, BusinessDirection>;
    accountMap: Map<string, Account>;
    categoryMap: Map<string, Category>;
    counterpartyMap: Map<string, Counterparty>;
    debtMap: Map<string, Debt>;
  };
  reportTotals: ReportSnapshot;
}) {
  const byCategory = useMemo(() => {
    const totals = new Map<string, number>();
    operations.forEach((operation) => {
      const key = maps.categoryMap.get(operation.category_id || '')?.name ?? 'Без статьи';
      if (operation.type === 'transfer') return;
      const current = totals.get(key) ?? 0;
      const sign = operation.type === 'income' ? 1 : operation.type === 'refund' || operation.type === 'expense' ? -1 : 0;
      totals.set(key, current + sign * operation.amount);
    });
    return [...totals.entries()].sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]));
  }, [operations, maps.categoryMap]);

  return (
    <div className="space-y-6">
      <SectionCard title="Период отчета" subtitle="Отчеты за день, неделю, месяц или произвольный период.">
        <div className="grid gap-4 md:grid-cols-4">
          <Field label="С даты">
            <input className="input" type="date" value={filters.from} onChange={(e) => setFilters({ ...filters, from: e.target.value })} />
          </Field>
          <Field label="По дату">
            <input className="input" type="date" value={filters.to} onChange={(e) => setFilters({ ...filters, to: e.target.value })} />
          </Field>
          <Field label="Направление">
            <select className="input" value={filters.directionId} onChange={(e) => setFilters({ ...filters, directionId: e.target.value })}>
              <option value="all">Все направления</option>
              {data.directions.map((direction) => <option key={direction.id} value={direction.id}>{direction.name}</option>)}
            </select>
          </Field>
          <div className="flex items-end">
            <div className="rounded-2xl border border-zinc-200 bg-zinc-50 px-4 py-3 text-sm text-zinc-600">Операций в отчете: <span className="font-medium text-zinc-950">{operations.length}</span></div>
          </div>
        </div>
      </SectionCard>

      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-5">
        <MetricCard label="Остаток на начало" value={formatCurrency(reportTotals.openingBalance)} />
        <MetricCard label="Поступления" value={formatCurrency(reportTotals.income)} />
        <MetricCard label="Расходы" value={formatCurrency(reportTotals.expense)} />
        <MetricCard label="Чистый поток" value={formatCurrency(reportTotals.netFlow)} />
        <MetricCard label="Остаток на конец" value={formatCurrency(reportTotals.closingBalance)} />
      </div>

      <SectionCard title="Разрез по статьям ДДС" subtitle="Быстрый управленческий срез по основным денежным потокам.">
        <div className="space-y-3">
          {byCategory.length ? byCategory.map(([category, value]) => (
            <div key={category} className="flex items-center justify-between rounded-2xl border border-zinc-200 px-4 py-3">
              <div className="font-medium text-zinc-900">{category}</div>
              <div className={cls('font-semibold', value >= 0 ? 'text-emerald-700' : 'text-red-700')}>{formatCurrency(value)}</div>
            </div>
          )) : <EmptyState text="За выбранный период данных нет." />}
        </div>
      </SectionCard>
    </div>
  );
}

function DirectoriesView({
  data,
  canManageSettings,
  onSaveDirection,
  onSaveAccount,
  onSaveCategory,
  onSaveCounterparty,
  onDeleteDirection,
  onDeleteAccount,
  onDeleteCategory,
  onDeleteCounterparty,
}: {
  data: AppData;
  canManageSettings: boolean;
  onSaveDirection: (direction: BusinessDirection) => Promise<void>;
  onSaveAccount: (account: Account) => Promise<void>;
  onSaveCategory: (category: Category) => Promise<void>;
  onSaveCounterparty: (counterparty: Counterparty) => Promise<void>;
  onDeleteDirection: (id: string) => Promise<void>;
  onDeleteAccount: (id: string) => Promise<void>;
  onDeleteCategory: (id: string) => Promise<void>;
  onDeleteCounterparty: (id: string) => Promise<void>;
}) {
  const [directionName, setDirectionName] = useState('');
  const [accountForm, setAccountForm] = useState({ name: '', type: 'bank', linked_direction_id: data.directions[0]?.id ?? '', opening_balance: '0', comment: '' });
  const [categoryForm, setCategoryForm] = useState({ name: '', type: 'expense', group_name: '', comment: '' });
  const [counterpartyForm, setCounterpartyForm] = useState({ name: '', type: 'client', comment: '' });

  return (
    <div className="space-y-6">
      {!canManageSettings ? <Alert tone="warning">У тебя режим просмотра. Управление справочниками доступно только администратору.</Alert> : null}
      <div className="grid gap-6 xl:grid-cols-2">
        <SectionCard title="Направления бизнеса" subtitle="Базовый справочник направлений, к которым привязываются операции.">
          <div className="space-y-3">
            {data.directions.map((direction) => (
              <div key={direction.id} className="flex items-center justify-between rounded-2xl border border-zinc-200 px-4 py-3">
                <div>
                  <div className="font-medium text-zinc-950">{direction.name}</div>
                  <div className="text-xs text-zinc-500">{direction.is_active ? 'Активно' : 'Неактивно'}</div>
                </div>
                <div className="flex items-center gap-3">
                  <Badge tone={direction.is_active ? 'soft' : 'light'}>{direction.is_active ? 'active' : 'inactive'}</Badge>
                  {canManageSettings ? <button className="text-xs font-medium text-red-600" onClick={() => void onDeleteDirection(direction.id)}>Удалить</button> : null}
                </div>
              </div>
            ))}
          </div>
          {canManageSettings ? (
            <form
              className="mt-4 flex flex-col gap-3 md:flex-row"
              onSubmit={(e) => {
                e.preventDefault();
                if (!directionName.trim()) return;
                void onSaveDirection({ id: generateId('dir'), name: directionName.trim(), is_active: true, comment: '' });
                setDirectionName('');
              }}
            >
              <input className="input flex-1" value={directionName} onChange={(e) => setDirectionName(e.target.value)} placeholder="Новое направление" />
              <button className="button-dark" type="submit">Добавить</button>
            </form>
          ) : null}
        </SectionCard>

        <SectionCard title="Счета и кассы" subtitle="Места хранения денег с начальным остатком и типом счета.">
          <div className="space-y-3">
            {data.accounts.map((account) => (
              <div key={account.id} className="rounded-2xl border border-zinc-200 px-4 py-3">
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <div className="font-medium text-zinc-950">{account.name}</div>
                    <div className="text-xs text-zinc-500">{account.type} · {data.directions.find((item) => item.id === account.linked_direction_id)?.name ?? 'Общий счет'}</div>
                  </div>
                  <div className="flex items-center gap-4">
                    <div className="font-semibold text-zinc-950">{formatCurrency(account.opening_balance)}</div>
                    {canManageSettings ? <button className="text-xs font-medium text-red-600" onClick={() => void onDeleteAccount(account.id)}>Удалить</button> : null}
                  </div>
                </div>
              </div>
            ))}
          </div>
          {canManageSettings ? (
            <form
              className="mt-4 grid gap-3 md:grid-cols-2"
              onSubmit={(e) => {
                e.preventDefault();
                if (!accountForm.name.trim()) return;
                void onSaveAccount({
                  id: generateId('acc'),
                  name: accountForm.name.trim(),
                  type: accountForm.type as Account['type'],
                  linked_direction_id: accountForm.linked_direction_id || null,
                  opening_balance: Number(accountForm.opening_balance || 0),
                  is_active: true,
                  comment: accountForm.comment,
                });
                setAccountForm({ name: '', type: 'bank', linked_direction_id: data.directions[0]?.id ?? '', opening_balance: '0', comment: '' });
              }}
            >
              <input className="input" value={accountForm.name} onChange={(e) => setAccountForm({ ...accountForm, name: e.target.value })} placeholder="Название счета" />
              <select className="input" value={accountForm.type} onChange={(e) => setAccountForm({ ...accountForm, type: e.target.value })}>
                <option value="cash">Наличные</option>
                <option value="bank">Банк</option>
                <option value="qr">QR</option>
                <option value="other">Иное</option>
              </select>
              <select className="input" value={accountForm.linked_direction_id} onChange={(e) => setAccountForm({ ...accountForm, linked_direction_id: e.target.value })}>
                <option value="">Без привязки</option>
                {data.directions.map((direction) => <option key={direction.id} value={direction.id}>{direction.name}</option>)}
              </select>
              <input className="input" type="number" value={accountForm.opening_balance} onChange={(e) => setAccountForm({ ...accountForm, opening_balance: e.target.value })} placeholder="Начальный остаток" />
              <input className="input md:col-span-2" value={accountForm.comment} onChange={(e) => setAccountForm({ ...accountForm, comment: e.target.value })} placeholder="Комментарий" />
              <button className="button-dark md:col-span-2" type="submit">Добавить счет</button>
            </form>
          ) : null}
        </SectionCard>
      </div>

      <div className="grid gap-6 xl:grid-cols-2">
        <SectionCard title="Статьи ДДС" subtitle="Справочник денежных статей для прихода, расхода и универсальных операций.">
          <div className="space-y-3">
            {data.categories.map((category) => (
              <div key={category.id} className="rounded-2xl border border-zinc-200 px-4 py-3">
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <div className="font-medium text-zinc-950">{category.name}</div>
                    <div className="text-xs text-zinc-500">{category.group_name} · {category.type}</div>
                  </div>
                  <div className="flex items-center gap-3">
                    <Badge tone="light">{category.type}</Badge>
                    {canManageSettings ? <button className="text-xs font-medium text-red-600" onClick={() => void onDeleteCategory(category.id)}>Удалить</button> : null}
                  </div>
                </div>
              </div>
            ))}
          </div>
          {canManageSettings ? (
            <form
              className="mt-4 grid gap-3 md:grid-cols-2"
              onSubmit={(e) => {
                e.preventDefault();
                if (!categoryForm.name.trim()) return;
                void onSaveCategory({
                  id: generateId('cat'),
                  name: categoryForm.name.trim(),
                  type: categoryForm.type as Category['type'],
                  group_name: categoryForm.group_name || 'Прочее',
                  is_active: true,
                  comment: categoryForm.comment,
                });
                setCategoryForm({ name: '', type: 'expense', group_name: '', comment: '' });
              }}
            >
              <input className="input" value={categoryForm.name} onChange={(e) => setCategoryForm({ ...categoryForm, name: e.target.value })} placeholder="Название статьи" />
              <select className="input" value={categoryForm.type} onChange={(e) => setCategoryForm({ ...categoryForm, type: e.target.value })}>
                <option value="income">Приход</option>
                <option value="expense">Расход</option>
                <option value="universal">Универсальная</option>
              </select>
              <input className="input" value={categoryForm.group_name} onChange={(e) => setCategoryForm({ ...categoryForm, group_name: e.target.value })} placeholder="Группа статьи" />
              <input className="input" value={categoryForm.comment} onChange={(e) => setCategoryForm({ ...categoryForm, comment: e.target.value })} placeholder="Комментарий" />
              <button className="button-dark md:col-span-2" type="submit">Добавить статью</button>
            </form>
          ) : null}
        </SectionCard>

        <SectionCard title="Контрагенты" subtitle="Клиенты, поставщики, подрядчики, сотрудники и прочие лица.">
          <div className="space-y-3">
            {data.counterparties.map((counterparty) => (
              <div key={counterparty.id} className="rounded-2xl border border-zinc-200 px-4 py-3">
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <div className="font-medium text-zinc-950">{counterparty.name}</div>
                    <div className="text-xs text-zinc-500">{counterparty.type}</div>
                  </div>
                  <div className="flex items-center gap-3">
                    <Badge tone="light">{counterparty.type}</Badge>
                    {canManageSettings ? <button className="text-xs font-medium text-red-600" onClick={() => void onDeleteCounterparty(counterparty.id)}>Удалить</button> : null}
                  </div>
                </div>
              </div>
            ))}
          </div>
          {canManageSettings ? (
            <form
              className="mt-4 grid gap-3 md:grid-cols-2"
              onSubmit={(e) => {
                e.preventDefault();
                if (!counterpartyForm.name.trim()) return;
                void onSaveCounterparty({
                  id: generateId('cp'),
                  name: counterpartyForm.name.trim(),
                  type: counterpartyForm.type as Counterparty['type'],
                  is_active: true,
                  comment: counterpartyForm.comment,
                });
                setCounterpartyForm({ name: '', type: 'client', comment: '' });
              }}
            >
              <input className="input" value={counterpartyForm.name} onChange={(e) => setCounterpartyForm({ ...counterpartyForm, name: e.target.value })} placeholder="Имя или название" />
              <select className="input" value={counterpartyForm.type} onChange={(e) => setCounterpartyForm({ ...counterpartyForm, type: e.target.value })}>
                <option value="client">Клиент</option>
                <option value="supplier">Поставщик</option>
                <option value="contractor">Подрядчик</option>
                <option value="employee">Сотрудник</option>
                <option value="other">Прочее</option>
              </select>
              <input className="input md:col-span-2" value={counterpartyForm.comment} onChange={(e) => setCounterpartyForm({ ...counterpartyForm, comment: e.target.value })} placeholder="Комментарий" />
              <button className="button-dark md:col-span-2" type="submit">Добавить контрагента</button>
            </form>
          ) : null}
        </SectionCard>
      </div>
    </div>
  );
}

function OperationModal({
  operation,
  defaultType,
  directions,
  accounts,
  categories,
  counterparties,
  currentUser,
  onClose,
  onSubmit,
}: {
  operation: Operation | null;
  defaultType: Operation['type'];
  directions: BusinessDirection[];
  accounts: Account[];
  categories: Category[];
  counterparties: Counterparty[];
  currentUser: SessionUser;
  onClose: () => void;
  onSubmit: (operation: Operation) => Promise<void>;
}) {
  const [form, setForm] = useState<Operation>({
    id: operation?.id ?? generateId('op'),
    operation_date: operation?.operation_date ?? today,
    created_at: operation?.created_at ?? new Date().toISOString(),
    type: operation?.type ?? defaultType,
    direction_id: operation?.direction_id ?? directions[0]?.id ?? '',
    account_id: operation?.account_id ?? accounts[0]?.id ?? '',
    to_account_id: operation?.to_account_id ?? null,
    category_id: operation?.category_id ?? firstMatchingCategory(categories, operation?.type ?? defaultType),
    counterparty_id: operation?.counterparty_id ?? null,
    amount: operation?.amount ?? 0,
    comment: operation?.comment ?? '',
    responsible_name: operation?.responsible_name ?? currentUser.name,
    status: operation?.status ?? 'posted',
    is_system_linked: operation?.is_system_linked ?? false,
    related_operation_id: operation?.related_operation_id ?? null,
    linked_debt_id: operation?.linked_debt_id ?? null,
  });
  const [showAdvanced, setShowAdvanced] = useState(Boolean(operation));

  const filteredCategories = categories.filter((category) => form.type === 'income' ? category.type !== 'expense' : form.type === 'expense' || form.type === 'refund' ? category.type !== 'income' : true);

  useEffect(() => {
    if (!form.account_id) return;
    const account = accounts.find((item) => item.id === form.account_id);
    if (account?.linked_direction_id && account.linked_direction_id !== form.direction_id) {
      setForm((current) => ({ ...current, direction_id: account.linked_direction_id ?? current.direction_id }));
    }
  }, [accounts, form.account_id, form.direction_id]);

  useEffect(() => {
    if (form.type === 'transfer') {
      if (!form.to_account_id || form.to_account_id === form.account_id) {
        const nextAccount = accounts.find((account) => account.id !== form.account_id);
        setForm((current) => ({ ...current, to_account_id: nextAccount?.id ?? null, category_id: null }));
      }
      return;
    }

    const allowedCategoryIds = new Set(filteredCategories.map((category) => category.id));
    if (!form.category_id || !allowedCategoryIds.has(form.category_id)) {
      setForm((current) => ({ ...current, category_id: firstMatchingCategory(categories, current.type), to_account_id: null }));
    }
  }, [accounts, categories, filteredCategories, form.account_id, form.category_id, form.to_account_id, form.type]);

  return (
    <ModalShell title={operation ? 'Редактировать операцию' : 'Новая операция'} subtitle="Приход, расход, перевод или возврат — только по фактическому движению денег." onClose={onClose}>
      <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); void onSubmit(form); }}>
        <div className="grid gap-4 md:grid-cols-2">
          <Field label="Дата операции">
            <input className="input" type="date" value={form.operation_date} onChange={(e) => setForm({ ...form, operation_date: e.target.value })} />
          </Field>
          <Field label="Тип операции">
            <select className="input" value={form.type} onChange={(e) => setForm({ ...form, type: e.target.value as Operation['type'], to_account_id: e.target.value === 'transfer' ? accounts[1]?.id ?? accounts[0]?.id ?? null : null })}>
              <option value="income">Приход</option>
              <option value="expense">Расход</option>
              <option value="transfer">Перевод между счетами</option>
              <option value="refund">Возврат клиенту</option>
            </select>
          </Field>
          <Field label="Направление бизнеса">
            <select className="input" value={form.direction_id} onChange={(e) => setForm({ ...form, direction_id: e.target.value })}>
              {directions.map((direction) => <option key={direction.id} value={direction.id}>{direction.name}</option>)}
            </select>
          </Field>
          <Field label={form.type === 'transfer' ? 'Счет-источник' : 'Счет / касса'}>
            <select className="input" value={form.account_id} onChange={(e) => setForm({ ...form, account_id: e.target.value })}>
              {accounts.map((account) => <option key={account.id} value={account.id}>{account.name}</option>)}
            </select>
          </Field>
          {form.type === 'transfer' ? (
            <Field label="Счет-получатель">
              <select className="input" value={form.to_account_id ?? ''} onChange={(e) => setForm({ ...form, to_account_id: e.target.value })}>
                {accounts.filter((account) => account.id !== form.account_id).map((account) => <option key={account.id} value={account.id}>{account.name}</option>)}
              </select>
            </Field>
          ) : (
            <Field label="Статья ДДС">
              <select className="input" value={form.category_id ?? ''} onChange={(e) => setForm({ ...form, category_id: e.target.value || null })}>
                {filteredCategories.map((category) => <option key={category.id} value={category.id}>{category.name}</option>)}
              </select>
            </Field>
          )}
          <Field label="Контрагент / источник">
            <select className="input" value={form.counterparty_id ?? ''} onChange={(e) => setForm({ ...form, counterparty_id: e.target.value || null })}>
              <option value="">Не указан</option>
              {counterparties.map((counterparty) => <option key={counterparty.id} value={counterparty.id}>{counterparty.name}</option>)}
            </select>
          </Field>
          <Field label="Сумма">
            <input className="input" type="number" min="0" step="0.01" value={form.amount} onChange={(e) => setForm({ ...form, amount: Number(e.target.value) })} />
          </Field>
        </div>
        <Field label="Комментарий">
          <textarea className="input min-h-28" value={form.comment} onChange={(e) => setForm({ ...form, comment: e.target.value })} />
        </Field>
        <div className="rounded-2xl border border-zinc-200 bg-zinc-50 p-4">
          <button type="button" className="text-sm font-medium text-zinc-900" onClick={() => setShowAdvanced((value) => !value)}>
            {showAdvanced ? 'Скрыть дополнительные поля' : 'Показать дополнительные поля'}
          </button>
          {showAdvanced ? (
            <div className="mt-4 grid gap-4 md:grid-cols-2">
              <Field label="Кто внес">
                <input className="input" value={form.responsible_name} onChange={(e) => setForm({ ...form, responsible_name: e.target.value })} />
              </Field>
              <Field label="Статус">
                <select className="input" value={form.status} onChange={(e) => setForm({ ...form, status: e.target.value as Operation['status'] })}>
                  <option value="posted">Проведено</option>
                  <option value="draft">Черновик</option>
                  <option value="cancelled">Отменено</option>
                </select>
              </Field>
            </div>
          ) : (
            <p className="mt-2 text-sm text-zinc-600">По умолчанию операция проводится сразу, а ответственным подставляется текущий пользователь.</p>
          )}
        </div>
        <div className="flex justify-end gap-3 pt-2">
          <button type="button" className="button-soft" onClick={onClose}>Отмена</button>
          <button type="submit" className="button-dark">Сохранить</button>
        </div>
      </form>
    </ModalShell>
  );
}

function DebtModal({
  debt,
  directions,
  counterparties,
  onClose,
  onSubmit,
}: {
  debt: Debt | null;
  directions: BusinessDirection[];
  counterparties: Counterparty[];
  onClose: () => void;
  onSubmit: (debt: Debt) => Promise<void>;
}) {
  const [form, setForm] = useState<Debt>({
    id: debt?.id ?? generateId('debt'),
    type: debt?.type ?? 'owed_to_us',
    direction_id: debt?.direction_id ?? directions[0]?.id ?? '',
    counterparty_id: debt?.counterparty_id ?? counterparties[0]?.id ?? '',
    total_amount: debt?.total_amount ?? 0,
    remaining_amount: debt?.remaining_amount ?? 0,
    issue_date: debt?.issue_date ?? today,
    due_date: debt?.due_date ?? null,
    comment: debt?.comment ?? '',
    status: debt?.status ?? 'open',
  });

  return (
    <ModalShell title={debt ? 'Редактировать долг' : 'Новый долг'} subtitle="Долг не влияет на текущий остаток до фактической оплаты." onClose={onClose}>
      <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); void onSubmit({ ...form, remaining_amount: Math.min(form.remaining_amount, form.total_amount) }); }}>
        <div className="grid gap-4 md:grid-cols-2">
          <Field label="Тип долга">
            <select className="input" value={form.type} onChange={(e) => setForm({ ...form, type: e.target.value as Debt['type'] })}>
              <option value="owed_to_us">Долг нам</option>
              <option value="we_owe">Наш долг</option>
            </select>
          </Field>
          <Field label="Направление">
            <select className="input" value={form.direction_id} onChange={(e) => setForm({ ...form, direction_id: e.target.value })}>
              {directions.map((direction) => <option key={direction.id} value={direction.id}>{direction.name}</option>)}
            </select>
          </Field>
          <Field label="Контрагент">
            <select className="input" value={form.counterparty_id} onChange={(e) => setForm({ ...form, counterparty_id: e.target.value })}>
              {counterparties.map((counterparty) => <option key={counterparty.id} value={counterparty.id}>{counterparty.name}</option>)}
            </select>
          </Field>
          <Field label="Дата возникновения">
            <input className="input" type="date" value={form.issue_date} onChange={(e) => setForm({ ...form, issue_date: e.target.value })} />
          </Field>
          <Field label="Общая сумма">
            <input className="input" type="number" min="0" step="0.01" value={form.total_amount} onChange={(e) => setForm({ ...form, total_amount: Number(e.target.value), remaining_amount: debt ? form.remaining_amount : Number(e.target.value) })} />
          </Field>
          <Field label="Остаток долга">
            <input className="input" type="number" min="0" step="0.01" value={form.remaining_amount} onChange={(e) => setForm({ ...form, remaining_amount: Number(e.target.value) })} />
          </Field>
          <Field label="Срок оплаты">
            <input className="input" type="date" value={form.due_date ?? ''} onChange={(e) => setForm({ ...form, due_date: e.target.value || null })} />
          </Field>
          <Field label="Статус">
            <select className="input" value={form.status} onChange={(e) => setForm({ ...form, status: e.target.value as Debt['status'] })}>
              <option value="open">Открыт</option>
              <option value="partial">Частично закрыт</option>
              <option value="closed">Закрыт</option>
            </select>
          </Field>
        </div>
        <Field label="Комментарий">
          <textarea className="input min-h-28" value={form.comment} onChange={(e) => setForm({ ...form, comment: e.target.value })} />
        </Field>
        <div className="flex justify-end gap-3 pt-2">
          <button type="button" className="button-soft" onClick={onClose}>Отмена</button>
          <button type="submit" className="button-dark">Сохранить</button>
        </div>
      </form>
    </ModalShell>
  );
}

function PlannedPaymentModal({
  payment,
  directions,
  accounts,
  categories,
  counterparties,
  onClose,
  onSubmit,
}: {
  payment: PlannedPayment | null;
  directions: BusinessDirection[];
  accounts: Account[];
  categories: Category[];
  counterparties: Counterparty[];
  onClose: () => void;
  onSubmit: (payment: PlannedPayment) => Promise<void>;
}) {
  const [form, setForm] = useState<PlannedPayment>({
    id: payment?.id ?? generateId('plan'),
    planned_date: payment?.planned_date ?? today,
    direction_id: payment?.direction_id ?? directions[0]?.id ?? '',
    account_id: payment?.account_id ?? accounts[0]?.id ?? null,
    category_id: payment?.category_id ?? categories[0]?.id ?? null,
    counterparty_id: payment?.counterparty_id ?? null,
    recurring_expense_id: payment?.recurring_expense_id ?? null,
    amount: payment?.amount ?? 0,
    comment: payment?.comment ?? '',
    status: payment?.status ?? 'planned',
  });

  return (
    <ModalShell title={payment ? 'Редактировать плановый платеж' : 'Новый плановый платеж'} subtitle="План не меняет текущий остаток, но участвует в оценке будущих обязательств." onClose={onClose}>
      <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); void onSubmit(form); }}>
        <div className="grid gap-4 md:grid-cols-2">
          <Field label="Дата планового платежа">
            <input className="input" type="date" value={form.planned_date} onChange={(e) => setForm({ ...form, planned_date: e.target.value })} />
          </Field>
          <Field label="Направление">
            <select className="input" value={form.direction_id} onChange={(e) => setForm({ ...form, direction_id: e.target.value })}>
              {directions.map((direction) => <option key={direction.id} value={direction.id}>{direction.name}</option>)}
            </select>
          </Field>
          <Field label="Счет предполагаемого списания">
            <select className="input" value={form.account_id ?? ''} onChange={(e) => setForm({ ...form, account_id: e.target.value || null })}>
              <option value="">Не указан</option>
              {accounts.map((account) => <option key={account.id} value={account.id}>{account.name}</option>)}
            </select>
          </Field>
          <Field label="Статья ДДС">
            <select className="input" value={form.category_id ?? ''} onChange={(e) => setForm({ ...form, category_id: e.target.value || null })}>
              <option value="">Не указана</option>
              {categories.map((category) => <option key={category.id} value={category.id}>{category.name}</option>)}
            </select>
          </Field>
          <Field label="Контрагент">
            <select className="input" value={form.counterparty_id ?? ''} onChange={(e) => setForm({ ...form, counterparty_id: e.target.value || null })}>
              <option value="">Не указан</option>
              {counterparties.map((counterparty) => <option key={counterparty.id} value={counterparty.id}>{counterparty.name}</option>)}
            </select>
          </Field>
          <Field label="Сумма">
            <input className="input" type="number" min="0" step="0.01" value={form.amount} onChange={(e) => setForm({ ...form, amount: Number(e.target.value) })} />
          </Field>
          <Field label="Статус">
            <select className="input" value={form.status} onChange={(e) => setForm({ ...form, status: e.target.value as PlannedPayment['status'] })}>
              <option value="planned">Запланирован</option>
              <option value="executed">Исполнен</option>
              <option value="cancelled">Отменен</option>
            </select>
          </Field>
        </div>
        <Field label="Комментарий">
          <textarea className="input min-h-28" value={form.comment} onChange={(e) => setForm({ ...form, comment: e.target.value })} />
        </Field>
        <div className="flex justify-end gap-3 pt-2">
          <button type="button" className="button-soft" onClick={onClose}>Отмена</button>
          <button type="submit" className="button-dark">Сохранить</button>
        </div>
      </form>
    </ModalShell>
  );
}

function RecurringExpenseModal({
  item,
  directions,
  accounts,
  categories,
  counterparties,
  onClose,
  onSubmit,
}: {
  item: RecurringExpense | null;
  directions: BusinessDirection[];
  accounts: Account[];
  categories: Category[];
  counterparties: Counterparty[];
  onClose: () => void;
  onSubmit: (item: RecurringExpense) => Promise<void>;
}) {
  const [form, setForm] = useState<RecurringExpense>({
    id: item?.id ?? generateId('recur'),
    name: item?.name ?? '',
    direction_id: item?.direction_id ?? directions[0]?.id ?? '',
    account_id: item?.account_id ?? accounts[0]?.id ?? null,
    category_id: item?.category_id ?? categories.find((category) => category.type !== 'income')?.id ?? categories[0]?.id ?? null,
    counterparty_id: item?.counterparty_id ?? null,
    amount: item?.amount ?? 0,
    frequency: item?.frequency ?? 'monthly',
    start_date: item?.start_date ?? today,
    next_due_date: item?.next_due_date ?? today,
    comment: item?.comment ?? '',
    is_active: item?.is_active ?? true,
  });

  return (
    <ModalShell title={item ? 'Редактировать регулярный расход' : 'Новый регулярный расход'} subtitle="Один шаблон — и дальше плановые платежи создаются в один клик." onClose={onClose}>
      <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); void onSubmit(form); }}>
        <div className="grid gap-4 md:grid-cols-2">
          <Field label="Название шаблона">
            <input className="input" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="Например, аренда магазина" />
          </Field>
          <Field label="Периодичность">
            <select className="input" value={form.frequency} onChange={(e) => setForm({ ...form, frequency: e.target.value as RecurringExpense['frequency'] })}>
              <option value="weekly">Раз в неделю</option>
              <option value="monthly">Раз в месяц</option>
              <option value="quarterly">Раз в квартал</option>
            </select>
          </Field>
          <Field label="Направление">
            <select className="input" value={form.direction_id} onChange={(e) => setForm({ ...form, direction_id: e.target.value })}>
              {directions.map((direction) => <option key={direction.id} value={direction.id}>{direction.name}</option>)}
            </select>
          </Field>
          <Field label="Счет списания">
            <select className="input" value={form.account_id ?? ''} onChange={(e) => setForm({ ...form, account_id: e.target.value || null })}>
              <option value="">Не указан</option>
              {accounts.map((account) => <option key={account.id} value={account.id}>{account.name}</option>)}
            </select>
          </Field>
          <Field label="Статья ДДС">
            <select className="input" value={form.category_id ?? ''} onChange={(e) => setForm({ ...form, category_id: e.target.value || null })}>
              <option value="">Не указана</option>
              {categories.filter((category) => category.type !== 'income').map((category) => <option key={category.id} value={category.id}>{category.name}</option>)}
            </select>
          </Field>
          <Field label="Контрагент">
            <select className="input" value={form.counterparty_id ?? ''} onChange={(e) => setForm({ ...form, counterparty_id: e.target.value || null })}>
              <option value="">Не указан</option>
              {counterparties.map((counterparty) => <option key={counterparty.id} value={counterparty.id}>{counterparty.name}</option>)}
            </select>
          </Field>
          <Field label="Дата старта">
            <input className="input" type="date" value={form.start_date} onChange={(e) => setForm({ ...form, start_date: e.target.value })} />
          </Field>
          <Field label="Ближайшая дата платежа">
            <input className="input" type="date" value={form.next_due_date} onChange={(e) => setForm({ ...form, next_due_date: e.target.value })} />
          </Field>
          <Field label="Сумма">
            <input className="input" type="number" min="0" step="0.01" value={form.amount} onChange={(e) => setForm({ ...form, amount: Number(e.target.value) })} />
          </Field>
          <Field label="Статус">
            <select className="input" value={form.is_active ? 'active' : 'inactive'} onChange={(e) => setForm({ ...form, is_active: e.target.value === 'active' })}>
              <option value="active">Активен</option>
              <option value="inactive">Остановлен</option>
            </select>
          </Field>
        </div>
        <Field label="Комментарий">
          <textarea className="input min-h-28" value={form.comment} onChange={(e) => setForm({ ...form, comment: e.target.value })} />
        </Field>
        <div className="flex justify-end gap-3 pt-2">
          <button type="button" className="button-soft" onClick={onClose}>Отмена</button>
          <button type="submit" className="button-dark">Сохранить</button>
        </div>
      </form>
    </ModalShell>
  );
}

function DebtRow({
  debt,
  maps,
  canEdit,
  canDelete,
  onEdit,
  onDelete,
  onOpenPayment,
}: {
  debt: Debt;
  maps: {
    directionMap: Map<string, BusinessDirection>;
    accountMap: Map<string, Account>;
    categoryMap: Map<string, Category>;
    counterpartyMap: Map<string, Counterparty>;
    debtMap: Map<string, Debt>;
  };
  canEdit: boolean;
  canDelete: boolean;
  onEdit: (debt: Debt) => void;
  onDelete: (id: string) => void;
  onOpenPayment: (debt: Debt) => void;
}) {
  return (
    <div className="rounded-2xl border border-zinc-200 bg-white p-4">
      <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
        <div className="space-y-1">
          <div className="font-medium text-zinc-950">{maps.counterpartyMap.get(debt.counterparty_id)?.name ?? '—'}</div>
          <div className="text-sm text-zinc-600">{maps.directionMap.get(debt.direction_id)?.name ?? '—'}</div>
          <div className="text-xs text-zinc-500">Возник: {formatDate(debt.issue_date)} · Срок: {formatDate(debt.due_date)}</div>
          {debt.comment ? <div className="text-sm leading-6 text-zinc-600">{debt.comment}</div> : null}
        </div>
        <div className="flex flex-col items-start gap-3 lg:items-end">
          <div className="text-right">
            <div className="text-sm text-zinc-500">Остаток</div>
            <div className="text-lg font-semibold text-zinc-950">{formatCurrency(debt.remaining_amount)}</div>
            <div className="text-xs text-zinc-500">из {formatCurrency(debt.total_amount)}</div>
          </div>
          <div className="flex flex-wrap gap-2">
            <StatusBadge status={debt.status} />
            {canEdit ? <button className="button-soft" onClick={() => onOpenPayment(debt)}>Оплата</button> : null}
            {canEdit ? <button className="button-soft" onClick={() => onEdit(debt)}>Редактировать</button> : null}
            {canDelete ? <button className="button-danger" onClick={() => onDelete(debt.id)}>Удалить</button> : null}
          </div>
        </div>
      </div>
    </div>
  );
}

function MetricCard({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="rounded-[28px] border border-zinc-200 bg-white p-5 shadow-[0_18px_60px_rgba(0,0,0,0.04)]">
      <div className="text-sm text-zinc-500">{label}</div>
      <div className="mt-3 text-3xl font-semibold tracking-tight text-zinc-950">{value}</div>
      {hint ? <div className="mt-2 text-xs leading-5 text-zinc-500">{hint}</div> : null}
    </div>
  );
}

function SectionCard({ title, subtitle, children }: { title: string; subtitle?: string; children: ReactNode }) {
  return (
    <section className="rounded-[30px] border border-zinc-200 bg-white p-5 shadow-[0_18px_60px_rgba(0,0,0,0.04)] lg:p-6">
      <div className="mb-5 flex flex-col gap-2 md:flex-row md:items-end md:justify-between">
        <div>
          <h3 className="text-lg font-semibold text-zinc-950">{title}</h3>
          {subtitle ? <p className="mt-1 text-sm leading-6 text-zinc-600">{subtitle}</p> : null}
        </div>
      </div>
      {children}
    </section>
  );
}

function CashGapRow({ label, value }: { label: string; value: number }) {
  return (
    <div className={cls('flex items-center justify-between rounded-2xl px-4 py-3', value < 0 ? 'bg-red-50 text-red-700' : 'bg-emerald-50 text-emerald-700')}>
      <span className="font-medium">{label}</span>
      <span className="font-semibold">{formatCurrency(value)}</span>
    </div>
  );
}

function DebtStat({ label, value }: { label: string; value: number }) {
  return (
    <div className="rounded-2xl border border-zinc-200 px-4 py-3">
      <div className="text-sm text-zinc-500">{label}</div>
      <div className="mt-2 text-2xl font-semibold text-zinc-950">{formatCurrency(value)}</div>
    </div>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="block">
      <span className="mb-2 block text-sm font-medium text-zinc-700">{label}</span>
      {children}
    </label>
  );
}

function EmptyState({ text }: { text: string }) {
  return <div className="rounded-2xl border border-dashed border-zinc-300 bg-zinc-50 px-4 py-8 text-center text-sm text-zinc-500">{text}</div>;
}

function Alert({ tone, children }: { tone: 'danger' | 'warning'; children: ReactNode }) {
  const styles = tone === 'danger' ? 'border-red-200 bg-red-50 text-red-700' : 'border-amber-200 bg-amber-50 text-amber-700';
  return <div className={cls('rounded-2xl border px-4 py-3 text-sm leading-6', styles)}>{children}</div>;
}

function Badge({ tone, children }: { tone: 'dark' | 'soft' | 'light'; children: ReactNode }) {
  const styles = {
    dark: 'border-zinc-700 bg-zinc-900 text-white',
    soft: 'border-zinc-300 bg-zinc-100 text-zinc-700',
    light: 'border-zinc-200 bg-white text-zinc-600',
  } as const;
  return <span className={cls('inline-flex rounded-full border px-3 py-1 text-xs font-medium uppercase tracking-[0.15em]', styles[tone])}>{children}</span>;
}

function StatusBadge({ status }: { status: string }) {
  const map: Record<string, string> = {
    posted: 'border-emerald-200 bg-emerald-50 text-emerald-700',
    draft: 'border-amber-200 bg-amber-50 text-amber-700',
    cancelled: 'border-zinc-200 bg-zinc-100 text-zinc-600',
    open: 'border-blue-200 bg-blue-50 text-blue-700',
    partial: 'border-amber-200 bg-amber-50 text-amber-700',
    closed: 'border-emerald-200 bg-emerald-50 text-emerald-700',
    planned: 'border-blue-200 bg-blue-50 text-blue-700',
    executed: 'border-emerald-200 bg-emerald-50 text-emerald-700',
  };
  const labelMap: Record<string, string> = {
    posted: 'Проведено',
    draft: 'Черновик',
    cancelled: 'Отменено',
    open: 'Открыт',
    partial: 'Частично',
    closed: 'Закрыт',
    planned: 'Запланирован',
    executed: 'Исполнен',
    cancelled_plan: 'Отменен',
  };
  return <span className={cls('inline-flex rounded-full border px-3 py-1 text-xs font-medium', map[status] ?? 'border-zinc-200 bg-zinc-100 text-zinc-600')}>{labelMap[status] ?? status}</span>;
}

function OperationTypeBadge({ type }: { type: string }) {
  const config: Record<string, { label: string; className: string }> = {
    income: { label: 'Приход', className: 'border-emerald-200 bg-emerald-50 text-emerald-700' },
    expense: { label: 'Расход', className: 'border-red-200 bg-red-50 text-red-700' },
    transfer: { label: 'Перевод', className: 'border-blue-200 bg-blue-50 text-blue-700' },
    refund: { label: 'Возврат', className: 'border-amber-200 bg-amber-50 text-amber-700' },
    partial_payment: { label: 'Частичная оплата', className: 'border-violet-200 bg-violet-50 text-violet-700' },
  };
  const item = config[type] ?? { label: type, className: 'border-zinc-200 bg-zinc-100 text-zinc-700' };
  return <span className={cls('inline-flex rounded-full border px-3 py-1 text-xs font-medium', item.className)}>{item.label}</span>;
}

function ModalShell({ title, subtitle, children, onClose }: { title: string; subtitle?: string; children: ReactNode; onClose: () => void }) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4 backdrop-blur-sm">
      <div className="max-h-[92vh] w-full max-w-3xl overflow-y-auto rounded-[32px] border border-zinc-200 bg-white p-6 shadow-[0_20px_100px_rgba(0,0,0,0.18)] lg:p-7">
        <div className="mb-6 flex items-start justify-between gap-4">
          <div>
            <h3 className="text-2xl font-semibold text-zinc-950">{title}</h3>
            {subtitle ? <p className="mt-2 text-sm leading-6 text-zinc-600">{subtitle}</p> : null}
          </div>
          <button className="button-soft" onClick={onClose}>Закрыть</button>
        </div>
        {children}
      </div>
    </div>
  );
}

export default App;
