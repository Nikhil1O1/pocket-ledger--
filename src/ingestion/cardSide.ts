import { getAccountType } from "@/dao/accounts";
import { listAllowlist } from "@/dao/senderAllowlist";
import { accountSender, deriveBank } from "@/lib/account";
import type { Channel, ParsedMessage } from "@/types";
import { resolveOnCard } from "./cardSignal";

/**
 * Whether a parsed message belongs on the card side, using the type of the
 * account it names. null means only the user can say: such a message always
 * waits in review, because a wrong guess counts a card's money twice.
 */
export async function onCardFor(
  message: { channel: Channel; sender: string },
  parsed: ParsedMessage
): Promise<boolean | null> {
  const last4 = parsed.accountLast4;
  const from = accountSender(message, parsed);
  const bank = last4 ? deriveBank(from.sender, await listAllowlist(), from.channel) : null;
  const type = bank && last4 ? await getAccountType(bank, last4) : null;
  return resolveOnCard(parsed.card ?? "bank", type);
}

/** `parsed` with an unsure side settled where the account can, for `categorize`. */
export async function withKnownSide(
  message: { channel: Channel; sender: string },
  parsed: ParsedMessage
): Promise<ParsedMessage> {
  const onCard = await onCardFor(message, parsed);
  return onCard === null ? parsed : { ...parsed, card: onCard ? "card" : "bank" };
}
