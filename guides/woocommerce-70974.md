# A race that was reported against WooCommerce, and what is shown of it here

[WooCommerce issue 70974](https://github.com/woocommerce/woocommerce/issues/70974), opened on 14 November 2026 by a user, reports that the block
checkout can sell the last unit twice. A collaborator of the project wrote on the same day that they had reproduced it on the latest trunk, and it was
handed on to be looked into on 2 December. On 27 December 2026 the issue was open, and the change that had been proposed for it
([71010](https://github.com/woocommerce/woocommerce/pull/71010)) was closed without being merged. **Look there for how it stands now.**

It was found by others. Nothing here is a finding of RewindLens about WooCommerce. What it is good for is a failure that was
not made up by us, of another kind than the incident `orders`: every single step is right, locked and committed, and the
fault lies between two of them.

## What was reported

1. A checkout **holds** the unit for its order. As long as the order is pending, everybody counts the hold.
2. The order becomes **"processing"**, and that is written. From here on its hold is not counted any more.
3. Whatever hangs on that status runs. A little later **the stock goes down**, and then the hold is deleted.

Between 2 and 3 the unit is neither held nor sold, as far as the next customer can see. The report measured some 30 ms, and a stock of -1.
It also says that orders sent at the very same moment never showed it. So the usual test of two at once finds nothing.

## Two things that were done with it, and they are not the same

| | The incident `holds` | The check on WooCommerce itself |
| - | - | - |
| What runs | A small shop of our own, on a real PostgreSQL | The official WooCommerce 11.3.0 on WordPress 7.1.1 and MariaDB 11.8 |
| Where it is | [`fixtures/incidents/holds`](../fixtures/incidents/holds), [`src/incidents/holds.ts`](../src/incidents/holds.ts) | [`scripts/upstream/woocommerce-70974`](../scripts/upstream/woocommerce-70974) |
| Run by RewindLens | **Yes:** captured moment, search, repairs, report | **No.** No fork, no search, no report. A script with two gates |
| Has run on | Local containers, and [real Virtax with captured memory](postgres-guest.md) as version 7 | Local containers only. **Never on Virtax** |
| What it shows | That RewindLens takes such a race apart, down to three events, and tells repairs apart | That the order of steps which is modelled is the one that WooCommerce 11.3.0 has |
| What it does not show | Anything about WooCommerce | Anything about RewindLens |

### The model

```bash
npm run guest:build
node src/cli.ts diagnose --incident holds --provider container --exact --parallel 4
```

The shop holds, marks as paid and settles in three transactions, as above. No code, name, table or text of WooCommerce is in it. The capture is
made while the card of the first order is being checked: **no transaction is open and the books are in order.** Only the process
knows that there is something under way. Of 14 events, three are needed:

| Event | What it does |
| - | - |
| `h05` the first card is approved | The order is paid. Its hold is still there and does not count any more |
| `h07` a second customer checks out | The lamp looks free, and is held a second time |
| `h11` the second card is approved | Two customers have paid for one lamp |

That these three are the only shortest set follows from the rules of the shop, and is worked out in
[`test/support/holds-by-hand.ts`](../test/support/holds-by-hand.ts) over all selections that can happen, without the shop's code, its
database or the search. A test on PostgreSQL then holds every replay of the search against that.

| Repair | On the captured moment | Why |
| - | - | - |
| Settle in the transaction that marks the order as paid | **Holds** | There is no between any more |
| Count the holds of paid orders as well | **Holds** | A hold ends when its units leave the stock |
| Wait 50 ms before looking at the stock | Fails | It makes the gap less likely to be hit. A gate stays shut for as long as it takes |
| Take the units off at the checkout, without holds | Fails, and **passes a clean test** | Right for every order that begins after it, wrong for the one that is under way |
| Count every hold, whatever became of its order | Ordinary business breaks | A unit that somebody cancelled is never sold again |

### The check on WooCommerce

It takes the package from WordPress.org, by its SHA-256, and two official images, by their digests:

```bash
curl -fO https://downloads.wordpress.org/plugin/woocommerce.11.3.0.zip
```

```bash
node scripts/upstream/woocommerce-70974/check.ts woocommerce.11.3.0.zip
```

A small plugin of our own, [`gate.php`](../scripts/upstream/woocommerce-70974/gate.php), makes the first checkout wait on one of two public hooks: right before its
order becomes "processing", or right after. Nothing else is changed, and nothing depends on how fast the computer is. Both ways in which WooCommerce can store
orders are tried, three rounds each. [What came out](../scripts/upstream/woocommerce-70974/result.json) on 27 December 2026:

| The first checkout waits | Its order | The second customer | Paid orders | Stock |
| - | - | - | - | - |
| right **before** the status is written, 6 rounds | pending, held | 409, out of stock, 6 of 6 | 1 | 0 |
| right **after**, 6 rounds | processing, held | **200, 6 of 6** | **2** | **-1** |

So what makes the difference is the status, and nothing about time. That is 11.3.0 with cash on delivery, one product and this gate. Later versions,
other ways to pay and how often it happens in a real shop were not looked at. A gate makes a gap as long as one likes: it shows that something can happen, and not how likely it is.

The containers are on a network without a way out, publish no port and hold made-up data. They and what they wrote are removed at the end:
the volumes too, which Docker gives them without a name of their own and which are read from the containers before those go. Then Docker is asked whether anything of it is left.
Only when it answers, and with nothing, the result is printed. A listing that fails is an error, and never "nothing left". The scripts in the issue were not used.
