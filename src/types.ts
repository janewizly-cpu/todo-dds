export type UserRole = 'admin' | 'employee' | 'viewer';
export type AccountType = 'cash' | 'bank' | 'qr' | 'other';
export type CategoryType = 'income' | 'expense' | 'universal';
export type CounterpartyType = 'client' | 'supplier' | 'contractor' | 'employee' | 'other';
export type OperationType =
  | 'income'
  | 'expense'
  | 'transfer'
  | 'refund'
  | 'debt_in'
  | 'debt_out'
  | 'partial_payment'
  | 'planned_payment';
export type OperationStatus = 'posted' | 'draft' | 'cancelled';
export type DebtType = 'owed_to_us' | 'we_owe';
export type DebtStatus = 'open' | 'partial' | 'closed';
export type PlannedPaymentStatus = 'planned' | 'executed' | 'cancelled';
export type RecurringExpenseFrequency = 'weekly' | 'monthly' | 'quarterly';

export interface BusinessDirection {
  id: string;
  name: string;
  is_active: boolean;
  comment: string;
}

export interface Account {
  id: string;
  name: string;
  type: AccountType;
  linked_direction_id: string | null;
  opening_balance: number;
  is_active: boolean;
  comment: string;
}

export interface Category {
  id: string;
  name: string;
  type: CategoryType;
  group_name: string;
  is_active: boolean;
  comment: string;
}

export interface Counterparty {
  id: string;
  name: string;
  type: CounterpartyType;
  is_active: boolean;
  comment: string;
}

export interface AppProfile {
  id: string;
  name: string;
  email: string;
  role: UserRole;
  is_active: boolean;
}

export interface Operation {
  id: string;
  operation_date: string;
  created_at: string;
  type: OperationType;
  direction_id: string;
  account_id: string;
  to_account_id: string | null;
  category_id: string | null;
  counterparty_id: string | null;
  amount: number;
  comment: string;
  responsible_name: string;
  status: OperationStatus;
  is_system_linked: boolean;
  related_operation_id: string | null;
  linked_debt_id: string | null;
}

export interface Debt {
  id: string;
  type: DebtType;
  direction_id: string;
  counterparty_id: string;
  total_amount: number;
  remaining_amount: number;
  issue_date: string;
  due_date: string | null;
  comment: string;
  status: DebtStatus;
}

export interface PlannedPayment {
  id: string;
  planned_date: string;
  direction_id: string;
  account_id: string | null;
  category_id: string | null;
  counterparty_id: string | null;
  recurring_expense_id: string | null;
  amount: number;
  comment: string;
  status: PlannedPaymentStatus;
}

export interface RecurringExpense {
  id: string;
  name: string;
  direction_id: string;
  account_id: string | null;
  category_id: string | null;
  counterparty_id: string | null;
  amount: number;
  frequency: RecurringExpenseFrequency;
  start_date: string;
  next_due_date: string;
  comment: string;
  is_active: boolean;
}

export interface AppData {
  directions: BusinessDirection[];
  accounts: Account[];
  categories: Category[];
  counterparties: Counterparty[];
  profiles: AppProfile[];
  operations: Operation[];
  debts: Debt[];
  plannedPayments: PlannedPayment[];
  recurringExpenses: RecurringExpense[];
}

export interface SessionUser {
  id: string;
  email: string;
  name: string;
  role: UserRole;
}

export interface ReportSnapshot {
  openingBalance: number;
  closingBalance: number;
  income: number;
  expense: number;
  netFlow: number;
}
