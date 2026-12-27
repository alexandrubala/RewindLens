// Does the race of https://github.com/woocommerce/woocommerce/issues/70974 happen in WooCommerce itself, whatever the clock says?
//
//   node scripts/upstream/woocommerce-70974/check.ts <woocommerce.11.3.0.zip> [--rounds <n>]
//
// This is no RewindLens run: no fork, no search, no captured moment, and no part of any report. It runs the official WooCommerce in the
// official images on this computer, with gate.php as the one thing added. Each round is played twice: the first checkout waits right
// before its order becomes "processing", and right after. Only the place of the gate differs. All of it is done with both ways in which
// WooCommerce can store orders: as posts, and in tables of their own.
//
// It downloads nothing. The package is given as a file, and has to be the one named here. The containers are on a network that leads
// nowhere, publish no port, hold made-up data only, and are removed at the end with all that they wrote. What came out is printed only
// when Docker has said that nothing of it is left. If it cannot say so, that is told, and the exit code is 1.
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { Owned, type Ran } from "./owned.ts";

const PACKAGE = { url: "https://downloads.wordpress.org/plugin/woocommerce.11.3.0.zip", sha256: "d9eb1e46df8309eb37b6f7f3fba51480f2a9a00e7feb10b1487592fde39accc6" };
const IMAGES = {
  wordpress: "wordpress:7.1.1-php8.3-apache@sha256:51464c8fdb100c5cd2ebfaec1834cf111d993bc4929ef2330c1cc721eda0fc30",
  mariadb: "mariadb:11.8@sha256:2b25eed044d8a905fc485627cd479a424b44561ae5f5a39b63cc3e89edbb20d8",
};

const { positionals: [zip], values } = parseArgs({ allowPositionals: true, options: { rounds: { type: "string", default: "3" } } });
const rounds = Number(values.rounds);
if (zip === undefined || !Number.isInteger(rounds) || rounds < 1 || rounds > 20) {
  console.error(`Give it the package, which is at ${PACKAGE.url}, and at most 20 rounds`);
  process.exit(2);
}
if (createHash("sha256").update(readFileSync(zip)).digest("hex") !== PACKAGE.sha256) {
  console.error("That file is not the package that this was written for");
  process.exit(2);
}

const run = `rewindlens-upstream-${randomUUID().slice(0, 8)}`;
const [shop, database] = [`${run}-shop`, `${run}-database`];
const label = `rewindlens-upstream=${run}`;
const secret = randomUUID();

function called(args: readonly string[], timeout = 120_000, env: Record<string, string> = {}): Ran {
  const { status, stdout, stderr, error } = spawnSync("docker", args, { encoding: "utf8", timeout, env: { ...process.env, ...env } });
  return { status, stdout: stdout ?? "", stderr: stderr || (error?.message ?? "") };
}
/** `may` is for a question whose failure is an answer, such as whether something is ready yet. Never for one about what is left. */
function docker(args: readonly string[], { may = false, env = {} }: { may?: boolean; env?: Record<string, string> } = {}): string {
  const { status, stdout, stderr } = called(args, 120_000, env);
  if (status !== 0 && !may) throw new Error(`docker ${args.slice(0, 2).join(" ")} ended with ${status}: ${stderr.trim().slice(-600)}`);
  return stdout.trim();
}
/** PHP inside the shop, as the user of its web server. */
const php = (...args: string[]): string => docker(["exec", "--user", "www-data", shop, "php", "-d", "memory_limit=512M", ...args]);

interface Round {
  readonly gate: "before" | "after";
  readonly reached: boolean;
  readonly ordersIn: string;
  readonly whileTheFirstWaits: { readonly status: string; readonly held: number; readonly stock: number };
  readonly first: { readonly http: number; readonly says: string };
  readonly second: { readonly http: number; readonly says: string };
  readonly orders: readonly string[];
  readonly stock: number;
}

function open(owned: Owned): void {
  const limits = ["--label", label, "--network", run, "--security-opt", "no-new-privileges", "--memory", "1g", "--pids-limit", "300", "--cpus", "2"];
  docker(["network", "create", "--internal", "--label", label, run]);
  // The password is for a database that lives for a minute on a network of two. It is taken from the environment, so no list of processes shows it.
  docker(["run", "--detach", "--name", database, "--network-alias", "database", ...limits, "--env", "MARIADB_ROOT_PASSWORD", "--env", "MARIADB_DATABASE=shop", IMAGES.mariadb], { env: { MARIADB_ROOT_PASSWORD: secret } });
  docker(
    ["run", "--detach", "--name", shop, ...limits, "--env", "WORDPRESS_DB_HOST=database", "--env", "WORDPRESS_DB_USER=root", "--env", "WORDPRESS_DB_NAME=shop", "--env", "WORDPRESS_DB_PASSWORD", "--env", "WORDPRESS_CONFIG_EXTRA", IMAGES.wordpress],
    { env: { WORDPRESS_DB_PASSWORD: secret, WORDPRESS_CONFIG_EXTRA: "define('WP_HTTP_BLOCK_EXTERNAL', true); define('DISABLE_WP_CRON', true); define('AUTOMATIC_UPDATER_DISABLED', true); define('WP_HOME', 'http://localhost'); define('WP_SITEURL', 'http://localhost');" } },
  );
  // Now, and not only at the end: a container that goes away by itself takes the names of its volumes along.
  owned.note();
  const until = Date.now() + 90_000;
  const ready = () => docker(["exec", shop, "sh", "-c", "test -f wp-config.php && php -r 'mysqli_report(0); exit(@mysqli_connect(\"database\", \"root\", getenv(\"WORDPRESS_DB_PASSWORD\"), \"shop\") ? 0 : 1);' && echo ready"], { may: true }) === "ready";
  while (!ready()) {
    if (Date.now() > until) throw new Error("the shop and its database did not start");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
  }
  docker(["exec", shop, "sh", "-c", "mkdir -p /gate /check wp-content/mu-plugins && chown www-data /gate"]);
  for (const file of ["setup.php", "race.php"]) docker(["cp", join(import.meta.dirname, file), `${shop}:/check/${file}`]);
  docker(["cp", join(import.meta.dirname, "gate.php"), `${shop}:/var/www/html/wp-content/mu-plugins/gate.php`]);
  docker(["cp", resolve(zip!), `${shop}:/tmp/woocommerce.zip`]);
  docker(["exec", shop, "sh", "-c", "chmod -R a+rX /check /tmp/woocommerce.zip wp-content/mu-plugins"]);
  for (const step of ["wordpress", "activate", "shop"]) php("/check/setup.php", step);
}

const STORES = ["posts", "wc_orders"] as const;
const isAsReported = ({ gate, reached, second, orders, stock }: Round): boolean =>
  reached && (gate === "after" ? orders.length === 2 && orders.every((status) => status === "wc-processing") && stock === -1 : orders.length === 1 && second.http >= 400 && stock === 0);

// Being told to stop does not end this program in the middle, with its containers still there. It comes to its own end, and removes them.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => {});

let failed = false;
let result: string | null = null;
let owned: Owned | null = null;
try {
  owned = new Owned(called, label);
  console.error(`Everything this run makes is labelled ${label}`);
  open(owned);
  const versions = JSON.parse(php("-r", "$_SERVER['HTTP_HOST'] = 'localhost'; require '/var/www/html/wp-load.php'; echo json_encode(array('woocommerce' => WC()->version, 'wordpress' => $GLOBALS['wp_version'], 'php' => PHP_VERSION, 'database' => $GLOBALS['wpdb']->db_server_info()));"));
  const played = STORES.flatMap((store) => {
    php("/check/setup.php", store);
    return Array.from({ length: rounds }, () => ["before", "after"] as const).flat().map((place) => JSON.parse(php("/check/race.php", place).split("\n").at(-1)!) as Round).map((round) => {
      if (round.ordersIn !== store) throw new Error(`the orders are in ${round.ordersIn}, and not in ${store}`);
      return round;
    });
  });
  failed = !played.every(isAsReported);
  result = JSON.stringify({ schema: "rewindlens.upstream-check/1", issue: "https://github.com/woocommerce/woocommerce/issues/70974", notice: "The official WooCommerce in local containers, with a gate plugin of our own. No RewindLens run, and no captured memory.", package: PACKAGE, images: IMAGES, versions, asReported: !failed, rounds: played }, null, 2);
} catch (error) {
  failed = true;
  console.error(error instanceof Error ? error.message : error);
  const log = docker(["logs", "--tail", "30", shop], { may: true });
  if (log !== "") console.error(log);
}
// Not known what is ours: then nothing was made, and there is nothing to remove.
if (owned !== null) {
  const { containers, networks, volumes, problems } = owned.remove();
  if (problems.length > 0) {
    failed = true;
    result = null;
    console.error(`NOT CLEANED UP, or not known to be. Containers and network have the label ${label}:\n${problems.map((problem) => `  - ${problem}`).join("\n")}`);
  } else console.error(`Removed ${containers} containers, ${networks} network and ${volumes} volumes. Docker lists none of them any more`);
}
if (result !== null) console.log(result);
process.exitCode = failed ? 1 : 0;
