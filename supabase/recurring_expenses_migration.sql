alter table public.planned_payments
  add column if not exists recurring_expense_id text;

create table if not exists public.recurring_expenses (
  id text primary key,
  name text not null,
  direction_id text not null references public.business_directions(id) on delete restrict,
  account_id text references public.accounts(id) on delete set null,
  category_id text references public.categories(id) on delete set null,
  counterparty_id text references public.counterparties(id) on delete set null,
  amount numeric(14,2) not null check (amount >= 0),
  frequency text not null check (frequency in ('weekly', 'monthly', 'quarterly')),
  start_date date not null default current_date,
  next_due_date date not null default current_date,
  comment text not null default '',
  is_active boolean not null default true,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now())
);

alter table public.planned_payments
  drop constraint if exists planned_payments_recurring_expense_fkey;

alter table public.planned_payments
  add constraint planned_payments_recurring_expense_fkey
  foreign key (recurring_expense_id)
  references public.recurring_expenses(id)
  on delete set null;

create trigger set_recurring_expenses_updated_at before update on public.recurring_expenses for each row execute procedure public.set_updated_at();

alter table public.recurring_expenses enable row level security;

drop policy if exists "recurring_expenses_select" on public.recurring_expenses;
drop policy if exists "recurring_expenses_insert_admin_employee" on public.recurring_expenses;
drop policy if exists "recurring_expenses_update_admin_employee" on public.recurring_expenses;
drop policy if exists "recurring_expenses_delete_admin" on public.recurring_expenses;

create policy "recurring_expenses_select" on public.recurring_expenses for select to authenticated using (true);
create policy "recurring_expenses_insert_admin_employee" on public.recurring_expenses for insert to authenticated with check (public.app_role() in ('admin', 'employee'));
create policy "recurring_expenses_update_admin_employee" on public.recurring_expenses for update to authenticated using (public.app_role() in ('admin', 'employee')) with check (public.app_role() in ('admin', 'employee'));
create policy "recurring_expenses_delete_admin" on public.recurring_expenses for delete to authenticated using (public.app_role() = 'admin');

comment on table public.recurring_expenses is 'Шаблоны регулярных расходов для быстрого формирования плановых платежей';
