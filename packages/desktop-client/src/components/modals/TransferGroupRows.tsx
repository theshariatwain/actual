// Shows the real transaction rows of a suggested or broken transfer inside
// the Find transfers / Check transfers window, using the same editable table
// as an account page, so a row can be categorised or changed before the
// transfer is approved.
import { useRef } from 'react';
import type { ReactNode } from 'react';
import { Trans, useTranslation } from 'react-i18next';

import { Text } from '@actual-app/components/text';
import { theme } from '@actual-app/components/theme';
import { View } from '@actual-app/components/view';
import { q } from '@actual-app/core/shared/query';
import { ungroupTransactions } from '@actual-app/core/shared/transactions';
import type { TransactionEntity } from '@actual-app/core/types/models';

import { ROW_HEIGHT } from '#components/table';
import type { TableHandleRef } from '#components/table';
import { TransactionList } from '#components/transactions/TransactionList';
import { useAccounts } from '#hooks/useAccounts';
import { SchedulesProvider } from '#hooks/useCachedSchedules';
import { useCategories } from '#hooks/useCategories';
import { useDateFormat } from '#hooks/useDateFormat';
import { usePayees } from '#hooks/usePayees';
import { SelectedProviderWithItems } from '#hooks/useSelected';
import { SplitsExpandedProvider } from '#hooks/useSplitsExpanded';
import { useTransactions } from '#hooks/useTransactions';
import { useCreatePayeeMutation } from '#payees';

export type TransferRowData = {
  byId: Map<string, TransactionEntity>;
  isLoading: boolean;
  refetch: () => void;
};

// Loads every transaction the window shows in one query. Rows refresh by
// themselves after an edit, an undo or a sync.
export function useTransferRowData(ids: string[]): TransferRowData {
  const query =
    ids.length > 0
      ? q('transactions')
          .filter({ id: { $oneof: ids } })
          .select('*')
          .options({ splits: 'grouped' })
      : undefined;
  const { transactions, isLoading, refetch } = useTransactions({
    query,
    options: { pageSize: Math.max(50, ids.length) },
  });

  const byId = new Map<string, TransactionEntity>();
  for (const transaction of transactions) {
    byId.set(transaction.id, transaction);
    for (const sub of transaction.subtransactions ?? []) {
      byId.set(sub.id, transaction);
    }
  }
  return {
    byId,
    isLoading,
    refetch: () => void refetch(),
  };
}

// Wraps the cards so every embedded table shares one set of providers.
export function TransferRowsProviders({ children }: { children: ReactNode }) {
  return (
    <SelectedProviderWithItems
      name="transfer-review"
      items={[]}
      fetchAllIds={async () => []}
      registerDispatch={() => {}}
      selectAllFilter={(item: TransactionEntity) =>
        !item._unmatched && !item.is_parent
      }
    >
      <SchedulesProvider query={undefined}>
        <SplitsExpandedProvider initialMode="collapse">
          {children}
        </SplitsExpandedProvider>
      </SchedulesProvider>
    </SelectedProviderWithItems>
  );
}

type TransferGroupRowsProps = {
  ids: Array<string | null | undefined>;
  data: TransferRowData;
};

export function TransferGroupRows({ ids, data }: TransferGroupRowsProps) {
  const table = useRef<TableHandleRef<TransactionEntity>>(null);
  const createPayee = useCreatePayeeMutation();
  const dateFormat = useDateFormat() || 'MM/dd/yyyy';
  const { data: accounts = [] } = useAccounts();
  const { data: payees = [] } = usePayees();
  const { data: { grouped: categoryGroups } = { grouped: [] } } =
    useCategories();

  const transactions: TransactionEntity[] = [];
  for (const id of ids) {
    const transaction = id ? data.byId.get(id) : undefined;
    if (transaction && !transactions.includes(transaction)) {
      transactions.push(transaction);
    }
  }

  if (transactions.length === 0) {
    return data.isLoading ? null : (
      <View style={{ fontSize: 12, color: theme.pageTextSubdued }}>
        <Trans>These transactions no longer exist.</Trans>
      </View>
    );
  }

  const allTransactions = ungroupTransactions(transactions);
  // Header row plus one row per transaction; table rows overlap by 1px.
  const height = ROW_HEIGHT + transactions.length * (ROW_HEIGHT - 1) + 2;

  return (
    <View
      // Escape while editing a cell should only stop editing, not close the
      // whole window.
      onKeyDown={event => {
        const target = event.target as HTMLElement;
        if (
          event.key === 'Escape' &&
          (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')
        ) {
          event.stopPropagation();
        }
      }}
      style={{
        height,
        flexShrink: 0,
        border: `1px solid ${theme.tableBorder}`,
        borderRadius: 4,
        overflow: 'hidden',
      }}
    >
      <TransactionList
        tableRef={table}
        account={undefined}
        transactions={transactions}
        allTransactions={allTransactions}
        loadMoreTransactions={() => {}}
        accounts={accounts}
        category={undefined}
        categoryGroups={categoryGroups}
        payees={payees}
        balances={null}
        showBalances={false}
        showReconciled
        showCleared
        showAccount
        isAdding={false}
        isNew={() => false}
        isMatched={() => false}
        dateFormat={dateFormat}
        hideFraction={false}
        renderEmpty={() => null}
        onSort={() => {}}
        sortField=""
        ascDesc="desc"
        onChange={() => {}}
        onRefetch={data.refetch}
        onCloseAddTransaction={() => {}}
        onCreatePayee={async name =>
          name.trim() === '' ? null : createPayee.mutateAsync({ name })
        }
        onApplyFilter={() => {}}
        onBatchDelete={() => {}}
        onBatchDuplicate={() => {}}
        onBatchLinkSchedule={() => {}}
        onBatchUnlinkSchedule={() => {}}
        onCreateRule={() => {}}
        onScheduleAction={() => {}}
        onMakeAsNonSplitTransactions={() => {}}
        showSelection={false}
        allowSplitTransaction={false}
        allowReorder={false}
      />
    </View>
  );
}

type BankDescriptionsProps = {
  sides: Array<{
    id: string;
    account_name: string | null;
    date: string;
    imported_payee: string | null;
  } | null>;
  formatDay: (date: string) => string;
};

// The description the bank file gave each side, which the table only shows
// once a payee has replaced it.
export function BankDescriptions({ sides, formatDay }: BankDescriptionsProps) {
  const { t } = useTranslation();
  const withText = sides.filter(
    (side): side is NonNullable<typeof side> => !!side?.imported_payee,
  );
  if (withText.length === 0) {
    return null;
  }
  return (
    <View style={{ gap: 2 }}>
      {withText.map(side => (
        <Text
          key={side.id}
          style={{ fontSize: 12, color: theme.pageTextSubdued }}
        >
          {t('Bank description ({{account}}, {{date}}): {{text}}', {
            account: side.account_name,
            date: formatDay(side.date),
            text: side.imported_payee,
          })}
        </Text>
      ))}
    </View>
  );
}
