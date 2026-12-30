import { useRouter } from "expo-router";
import { useCallback, useEffect, useState } from "react";
import { Pressable } from "react-native";
import { AppIcon, ListGroup, ListRow, useToast } from "@/components";
import {
  countBillsAgain,
  dismissCardsNotice,
  getCardsNotice,
  type CardsNotice as Notice,
} from "@/dao/cards";
import { accountDisplayName } from "@/lib/account";
import { haptics } from "@/lib/haptics";
import { useLedgerStore } from "@/store/ledgerStore";
import { useTheme } from "@/theme";

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * Shown on Home once after the update that split cards from bank money: why
 * past totals changed, and what only the user can settle. Nothing they excluded
 * is counted again unless they tap it.
 */
export function CardsNotice() {
  const { colors } = useTheme();
  const router = useRouter();
  const toast = useToast();
  const refreshKey = useLedgerStore((s) => s.refreshKey);
  const bumpRefresh = useLedgerStore((s) => s.bumpRefresh);
  const [notice, setNotice] = useState<Notice | null>(null);

  const load = useCallback(async () => setNotice(await getCardsNotice()), []);
  useEffect(() => {
    load();
  }, [load, refreshKey]);

  if (!notice) return null;
  const { moved, unknownCards, excludedBills } = notice;

  const dismiss = async () => {
    setNotice(null);
    await dismissCardsNotice();
  };

  const countBills = async () => {
    await countBillsAgain(excludedBills);
    haptics.confirm();
    toast({
      message: `${plural(excludedBills.length, "bill payment counts", "bill payments count")} again`,
      type: "success",
    });
    bumpRefresh();
  };

  return (
    <ListGroup>
      <ListRow
        icon="CreditCard"
        title={
          moved > 0
            ? `${plural(moved, "entry", "entries")} moved to Cards`
            : "Credit cards have their own tab"
        }
        subtitle="Home now counts a card’s money when you pay the bill, so past months can change."
        trailing={
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Dismiss notice"
            hitSlop={10}
            onPress={dismiss}
          >
            <AppIcon name="X" size={18} color={colors.textTertiary} />
          </Pressable>
        }
      />
      {unknownCards.length ? (
        <ListRow
          icon="Info"
          title={
            unknownCards.length === 1
              ? `Is ${accountDisplayName(unknownCards[0])} a credit card?`
              : `Are these ${unknownCards.length} cards credit cards?`
          }
          subtitle="The messages don’t say. Set the type in Accounts."
          chevron
          onPress={() =>
            router.push({ pathname: "/settings/organize", params: { tab: "accounts" } })
          }
        />
      ) : null}
      {excludedBills.length ? (
        <ListRow
          icon="Prohibit"
          title={`${plural(excludedBills.length, "card bill payment isn’t", "card bill payments aren’t")} counted`}
          subtitle="Excluded from totals. Tap to count again."
          chevron
          onPress={countBills}
        />
      ) : null}
    </ListGroup>
  );
}
