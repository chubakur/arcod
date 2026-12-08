// Provider registry: the compiler's knowledge about the infrastructure a
// capability can be bound to. The model names a capability (kv, sql, queue...);
// the environment names a provider (redis, postgres, kafka...).
export interface ProviderContext {
  host: string;
  port: number;
  alias?: string;
  args: Record<string, string | number | boolean>;
}

// The env variable a caller reads for an external service: Payments -> PAYMENTS_URL.
export function endpointEnv(alias: string): string {
  return alias.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[^A-Za-z0-9]+/g, '_').toUpperCase() + '_URL';
}

// A loopback URL written on the developer machine — `localhost`, `127.0.0.1`
// or `[::1]` — points at the container's own loopback inside the compose
// network, where nothing listens. endpoint has rewritten it to the host
// gateway since #42; any OpenAI-compatible baseUrl takes the same rule, or a
// proxy on the host answers ECONNREFUSED (issue #67).
// The authority of a URL, split once so every caller agrees what the host is.
function authorityOf(url: string): { scheme: string; prefix: string; host: string; tail: string } | null {
  const schemeEnd = url.indexOf('://');
  const scheme = schemeEnd > 0 && /^[A-Za-z][A-Za-z0-9+.-]*$/.test(url.slice(0, schemeEnd)) ? url.slice(0, schemeEnd + 3) : '';
  const rest = url.slice(scheme.length);
  if (!rest) return null;
  const ends = [rest.indexOf('/'), rest.indexOf('?'), rest.indexOf('#')].filter((index) => index >= 0);
  const end = ends.length > 0 ? Math.min(...ends) : rest.length;
  const authority = rest.slice(0, end);
  const at = authority.lastIndexOf('@');
  const prefix = authority.slice(0, at + 1);
  const hostport = authority.slice(at + 1);
  const colon = hostport.startsWith('[') ? hostport.indexOf(']') + 1 : hostport.lastIndexOf(':');
  const host = (colon === -1 ? hostport : hostport.slice(0, colon)).toLowerCase();
  if (!host) return null;
  return { scheme, prefix, host, tail: hostport.slice(host.length) + rest.slice(authority.length) };
}

// Only the host of the URL is rewritten. The old substring replace also hit a
// path (`/localhost/health`) and a longer name (`notlocalhost`), turning an
// address that already worked into a different one — the same class as #42.
export function hostGatewayUrl(url: string): string {
  const parts = authorityOf(url);
  if (!parts || (parts.host !== 'localhost' && parts.host !== '127.0.0.1' && parts.host !== '[::1]')) return url;
  return parts.scheme + parts.prefix + 'host.docker.internal' + parts.tail;
}

// Whether the URL names this machine (or the gateway that stands for it).
// compose asks the same question to decide on `extra_hosts`; a substring is
// not a host, so both callers share one matcher.
export function hostLocalUrl(url: string): boolean {
  const parts = authorityOf(url);
  return !!parts && (parts.host === 'localhost' || parts.host === '127.0.0.1' || parts.host === '[::1]' || parts.host === 'host.docker.internal');
}

export interface ProviderSpec {
  name: string;
  capability: string;
  // Bind arguments this provider reads beyond the universal BIND_ARGS.
  // Undefined means "not declared" (a plugin manifest without an args map):
  // check cannot call an argument unknown, so it stays silent.
  options?: string[];
  // Capabilities beyond the primary one this provider can also satisfy.
  // Redis is the reference zero-dependency broker: kv, stream pub/sub and
  // queue lists ride one process.
  extraCapabilities?: string[];
  image?: string;
  // external providers are configured, not provisioned: Sentry, for instance.
  external?: boolean;
  // A plugin provider may ship a runtime adapter. `dir` is the package
  // directory on disk; the build copies `adapter` into the generated service
  // instead of importing the package at runtime.
  runtime?: { adapter: string; export?: string; dir: string };
  requires?: string[];
  // A capability this provider declares but the generated service cannot
  // execute: the container is provisioned, the runtime has no driver, and the
  // work silently falls back to memory. The text names what is missing; check
  // turns it into A083 when a service actually uses that capability.
  noRuntime?: string;
  // A bucket that can sign a URL (B205): io.blobSign asks for a presigned
  // upload/download, and a provider without it can only answer at runtime.
  presign?: boolean;
  port?: number;
  extraPorts?: number[];
  command?: string[];
  env?: Record<string, string>;
  healthcheck?: {
    test: string;
    interval: string;
    timeout: string;
    retries: number;
    startPeriod?: string;
  };
  volumes?: string[];
  oneShot?: boolean;
  // Env keys (container env or app env) that carry credentials. Generators put
  // them in a Secret instead of a ConfigMap; --- marks no heuristic guessing.
  secrets?: string[];
  appEnv?: (ctx: ProviderContext) => Record<string, string>;
}

// Arguments every binding may carry: the address, the container port, whether
// compose publishes it, and a file copied into the provider. Anything else is
// a provider option and has to be declared by that provider.
export const BIND_ARGS = ['expose', 'host', 'import', 'port'] as const;

const pgHealth = { test: '["CMD-SHELL", "pg_isready -U arcod"]', interval: '2s', timeout: '2s', retries: 30 };

export const PROVIDERS: Record<string, ProviderSpec> = {
  redis: {
    name: 'redis',
    capability: 'kv',
    // terraform renders a managed cluster from this one; compose pins a tag
    // with `image` instead.
    options: ['version'],
    extraCapabilities: ['stream', 'queue'],
    image: 'redis:7-alpine',
    port: 6379,
    command: ['redis-server', '--save', '', '--appendonly', 'no'],
    healthcheck: { test: '["CMD", "redis-cli", "ping"]', interval: '2s', timeout: '2s', retries: 30 },
    appEnv: ({ host, port }) => ({ KV_HOST: host, KV_PORT: String(port), REDIS_URL: 'redis://' + host + ':' + port }),
  },
  postgres: {
    name: 'postgres',
    options: ['version'],
    secrets: ['POSTGRES_PASSWORD', 'DATABASE_URL'],
    capability: 'sql',
    image: 'postgres:16-alpine',
    port: 5432,
    env: { POSTGRES_USER: 'arcod', POSTGRES_PASSWORD: 'arcod', POSTGRES_DB: 'arcod' },
    healthcheck: pgHealth,
    volumes: ['pgdata:/var/lib/postgresql/data'],
    appEnv: ({ host, port }) => ({ DATABASE_URL: 'postgres://arcod:arcod@' + host + ':' + port + '/arcod' }),
  },
  // Postgres with the pgvector extension (B276). It speaks the same wire
  // protocol as postgres — the generated service reuses PgConnection — and
  // adds one SQL surface: a vector column and the <=> distance operator. The
  // service creates the table and the HNSW index on the first call, so the
  // binding needs no migration step of its own.
  pgvector: {
    name: 'pgvector',
    options: ['dim', 'version'],
    secrets: ['POSTGRES_PASSWORD', 'VECTOR_URL'],
    capability: 'vector',
    image: 'pgvector/pgvector:pg16',
    port: 5432,
    env: { POSTGRES_USER: 'arcod', POSTGRES_PASSWORD: 'arcod', POSTGRES_DB: 'arcod' },
    healthcheck: pgHealth,
    volumes: ['vectordata:/var/lib/postgresql/data'],
    appEnv: ({ host, port, args }) => ({
      VECTOR_URL: 'postgres://arcod:arcod@' + host + ':' + port + '/arcod',
      ...(args.dim == null ? {} : { VECTOR_DIM: String(args.dim) }),
    }),
  },
  mysql: {
    name: 'mysql',
    secrets: ['MYSQL_ROOT_PASSWORD', 'MYSQL_PASSWORD', 'DATABASE_URL'],
    capability: 'sql',
    image: 'mysql:8.4',
    port: 3306,
    env: { MYSQL_ROOT_PASSWORD: 'arcod', MYSQL_DATABASE: 'arcod', MYSQL_USER: 'arcod', MYSQL_PASSWORD: 'arcod' },
    healthcheck: { test: '["CMD", "mysqladmin", "ping", "-h", "127.0.0.1", "-parcod"]', interval: '2s', timeout: '2s', retries: 30 },
    volumes: ['mysqldata:/var/lib/mysql'],
    appEnv: ({ host, port }) => ({ DATABASE_URL: 'mysql://arcod:arcod@' + host + ':' + port + '/arcod' }),
  },
  mariadb: {
    name: 'mariadb',
    secrets: ['MARIADB_ROOT_PASSWORD', 'MARIADB_PASSWORD', 'DATABASE_URL'],
    capability: 'sql',
    image: 'mariadb:11',
    port: 3306,
    env: { MARIADB_ROOT_PASSWORD: 'arcod', MARIADB_DATABASE: 'arcod', MARIADB_USER: 'arcod', MARIADB_PASSWORD: 'arcod' },
    healthcheck: { test: '["CMD", "healthcheck.sh", "--connect", "--innodb_initialized"]', interval: '2s', timeout: '2s', retries: 30 },
    volumes: ['mariadbdata:/var/lib/mysql'],
    appEnv: ({ host, port }) => ({ DATABASE_URL: 'mysql://arcod:arcod@' + host + ':' + port + '/arcod' }),
  },
  mongodb: {
    name: 'mongodb',
    secrets: ['MONGO_URL'],
    capability: 'document',
    image: 'mongo:7',
    port: 27017,
    healthcheck: { test: '["CMD", "mongosh", "--quiet", "--eval", "db.adminCommand({ping:1})"]', interval: '2s', timeout: '2s', retries: 30 },
    volumes: ['mongodata:/data/db'],
    appEnv: ({ host, port }) => ({ MONGO_URL: 'mongodb://' + host + ':' + port + '/arcod' }),
  },
  keycloak: {
    name: 'keycloak',
    secrets: ['KC_BOOTSTRAP_ADMIN_PASSWORD'],
    capability: 'identity',
    image: 'quay.io/keycloak/keycloak:26.0',
    port: 8080,
    command: ['start-dev'],
    env: {
      KC_BOOTSTRAP_ADMIN_USERNAME: 'admin',
      KC_BOOTSTRAP_ADMIN_PASSWORD: 'admin',
      KC_HEALTH_ENABLED: 'true',
    },
    healthcheck: { test: '["CMD-SHELL", "exec 3<>/dev/tcp/127.0.0.1/9000; echo -e \'GET /health/ready HTTP/1.1\\r\\nHost: localhost\\r\\n\\r\\n\' >&3; head -1 <&3 | grep -q 200"]', interval: '5s', timeout: '5s', retries: 40, startPeriod: '20s' },
    appEnv: ({ host, port }) => ({ KEYCLOAK_URL: 'http://' + host + ':' + port }),
  },
  // An address somewhere else: nothing is provisioned, the service is only
  // put on the compose network and described by its URL. Bodies reach it
  // through io.remote, never by building a URL themselves.
  // Served by the service itself: no image, no container, nothing to
  // provision. The binding exists so "where do events come from" is answered
  // in the environment like every other capability.
  websocket: {
    name: 'websocket',
    capability: 'stream',
    external: true,
  },
  endpoint: {
    name: 'endpoint',
    capability: 'endpoint',
    // gateway: true is accepted for the specs written before #42 made the
    // declaration follow the URL; it stays declared so W035 does not advise
    // against an argument the README used to document.
    options: ['gateway', 'network', 'url'],
    external: true,
    appEnv: ({ alias, args }) => {
      const name = typeof alias === 'string' && alias.length > 0 ? alias : 'external';
      // A service on the host is reachable from a container only through the
      // host gateway; the alias keeps the URL stable inside the network.
      const url = hostGatewayUrl(String(args.url ?? ''));
      return { [endpointEnv(name)]: url };
    },
  },
  // Both speak the OpenAI-compatible /chat/completions shape. Ollama is local
  // and keyless; openai is any compatible endpoint, including a proxy.
  ollama: {
    name: 'ollama',
    capability: 'llm',
    // dim is a declared contract, not a request option: the endpoint picks the
    // width, the spec promises it, and the runtime rejects a vector of another
    // size before it can be stored next to the rest.
    options: ['model', 'dim'],
    external: true,
    port: 11434,
    appEnv: ({ host, port, args }) => ({
      LLM_BASE_URL: 'http://' + host + ':' + port + '/v1',
      LLM_MODEL: String(args.model ?? 'qwen2.5-coder:7b'),
      LLM_API_KEY: '',
      ...(args.dim == null ? {} : { LLM_EMBED_DIM: String(args.dim) }),
    }),
  },
  openai: {
    name: 'openai',
    options: ['baseUrl', 'model', 'dim'],
    secrets: ['LLM_API_KEY'],
    capability: 'llm',
    external: true,
    port: 443,
    appEnv: ({ args }) => ({
      LLM_BASE_URL: hostGatewayUrl(String(args.baseUrl ?? 'https://api.openai.com/v1')),
      LLM_MODEL: String(args.model ?? 'gpt-4o-mini'),
      // Filled from the host environment at compose time; the spec never
      // carries the key.
      LLM_API_KEY: '${LLM_API_KEY:-}',
      ...(args.dim == null ? {} : { LLM_EMBED_DIM: String(args.dim) }),
    }),
  },
  // Dev transport for blob: S3 without a cloud account. The service talks to
  // it with the same hand-written SigV4 client it uses against AWS, and it
  // listens on 9000, so a spec that writes s3(host: "s3", port: 9000) does not
  // change. It replaced minio/minio, which left Docker Hub in November 2025 —
  // compose answered "pull access denied" and every s3 example stopped
  // starting. moto answers bucket create, put, get and delete; a production
  // binding is still the managed bucket, not this container.
  s3: {
    name: 's3',
    secrets: ['S3_SECRET_KEY'],
    capability: 'blob',
    presign: true,
    image: 'motoserver/moto:5.2.6',
    port: 9000,
    command: ['-H', '0.0.0.0', '-p', '9000'],
    // The image is python-slim: no curl, no wget, and its /bin/sh is dash, which
    // has no /dev/tcp — so the first version of this check reported moto
    // unhealthy while it was serving requests (run 46372234511). python is the
    // one interpreter guaranteed here; the S3 round-trip itself is asserted by
    // the operation that runs right after the stack is up.
    healthcheck: {
      test: '["CMD", "python", "-c", "import socket,sys;s=socket.socket();s.settimeout(2);sys.exit(0 if s.connect_ex((\'127.0.0.1\',9000))==0 else 1)"]',
      interval: '5s',
      timeout: '3s',
      retries: 30,
      startPeriod: '5s',
    },
    appEnv: ({ host, port }) => ({ S3_ENDPOINT: 'http://' + host + ':' + port, S3_ACCESS_KEY: 'minio', S3_SECRET_KEY: 'minio123' }),
  },
  // Dev transport: Mailpit accepts SMTP on 1025 and shows what arrived on
  // 8025. A letter that "sent" but was never delivered is visible here, so the
  // example can assert on the mailbox instead of trusting a socket write.
  mailpit: {
    name: 'mailpit',
    capability: 'mail',
    image: 'axllent/mailpit:v1.21',
    port: 1025,
    extraPorts: [8025],
    env: { MP_MAX_MESSAGES: '500' },
    healthcheck: { test: '["CMD", "wget", "-qO-", "http://127.0.0.1:8025/livez"]', interval: '2s', timeout: '2s', retries: 30 },
    appEnv: ({ host, port }) => ({
      SMTP_HOST: host,
      SMTP_PORT: String(port),
      // Mailpit speaks plain SMTP inside the compose network; a production
      // relay upgrades with STARTTLS and authenticates.
      SMTP_SECURE: '0',
      SMTP_USER: '',
      SMTP_PASSWORD: '',
    }),
  },
  // Any relay the developer or an operator runs: configured, not provisioned.
  // host/port come from the bind (bind mail -> smtp(host: "smtp.example.com",
  // port: 587)); the account and password stay in secrets, never the spec.
  smtp: {
    name: 'smtp',
    capability: 'mail',
    options: ['from', 'secure', 'user'],
    secrets: ['SMTP_PASSWORD'],
    external: true,
    port: 587,
    appEnv: ({ host, port, args }) => ({
      SMTP_HOST: host,
      SMTP_PORT: String(port),
      // 587 speaks plain SMTP and upgrades with STARTTLS; 465 is TLS from the
      // first byte. Defaulting 587 to implicit TLS made a relay hang until the
      // timeout, so the bind names which one it is (secure: true).
      SMTP_SECURE: args.secure === true ? '1' : '0',
      SMTP_STARTTLS: args.secure === true ? '0' : '1',
      SMTP_USER: String(args.user ?? ''),
      SMTP_PASSWORD: '${SMTP_PASSWORD:-}',
      ...(args.from == null ? {} : { SMTP_FROM: String(args.from) }),
    }),
  },
  rabbitmq: {
    name: 'rabbitmq',
    secrets: ['RABBITMQ_DEFAULT_PASS', 'AMQP_URL'],
    capability: 'queue',
    noRuntime: 'the generated service has no AMQP driver: jobs would run in process and lose messages on restart',
    image: 'rabbitmq:3.13-management-alpine',
    port: 5672,
    extraPorts: [15672],
    env: { RABBITMQ_DEFAULT_USER: 'arcod', RABBITMQ_DEFAULT_PASS: 'arcod' },
    healthcheck: { test: '["CMD", "rabbitmq-diagnostics", "-q", "ping"]', interval: '5s', timeout: '5s', retries: 30 },
    volumes: ['rabbitmqdata:/var/lib/rabbitmq'],
    appEnv: ({ host, port }) => ({ AMQP_URL: 'amqp://arcod:arcod@' + host + ':' + port }),
  },
  kafka: {
    name: 'kafka',
    capability: 'queue',
    noRuntime: 'the generated service has no Kafka driver: jobs would run in process and lose messages on restart',
    image: 'apache/kafka:3.8.0',
    port: 9092,
    env: {
      KAFKA_NODE_ID: '1',
      KAFKA_PROCESS_ROLES: 'broker,controller',
      KAFKA_LISTENERS: 'PLAINTEXT://:9092,CONTROLLER://:9093',
      KAFKA_ADVERTISED_LISTENERS: 'PLAINTEXT://kafka:9092',
      KAFKA_CONTROLLER_LISTENER_NAMES: 'CONTROLLER',
      KAFKA_LISTENER_SECURITY_PROTOCOL_MAP: 'CONTROLLER:PLAINTEXT,PLAINTEXT:PLAINTEXT',
      KAFKA_CONTROLLER_QUORUM_VOTERS: '1@kafka:9093',
      KAFKA_OFFSETS_TOPIC_REPLICATION_FACTOR: '1',
      KAFKA_TRANSACTION_STATE_LOG_REPLICATION_FACTOR: '1',
      KAFKA_TRANSACTION_STATE_LOG_MIN_ISR: '1',
      CLUSTER_ID: 'MkU3OEVBNTcwNTJENDM2Qk',
    },
    healthcheck: { test: '["CMD-SHELL", "/opt/kafka/bin/kafka-topics.sh --bootstrap-server localhost:9092 --list >/dev/null 2>&1"]', interval: '10s', timeout: '10s', retries: 30, startPeriod: '20s' },
    volumes: ['kafkadata:/var/lib/kafka/data'],
    appEnv: ({ host, port }) => ({ KAFKA_BROKERS: host + ':' + port }),
  },
  nginx: {
    name: 'nginx',
    capability: 'proxy',
    image: 'nginx:1.27-alpine',
    port: 80,
    appEnv: ({ host, port }) => ({ PROXY_URL: 'http://' + host + ':' + port }),
  },
  liquibase: {
    name: 'liquibase',
    capability: 'migrations',
    image: 'liquibase/liquibase:4.29',
    command: ['update'],
    oneShot: true,
    volumes: ['migrations:/liquibase/changelog'],
    appEnv: () => ({}),
  },
  clickhouse: {
    name: 'clickhouse',
    secrets: ['CLICKHOUSE_PASSWORD'],
    capability: 'olap',
    image: 'clickhouse/clickhouse-server:24.8-alpine',
    port: 8123,
    extraPorts: [9000],
    env: { CLICKHOUSE_DB: 'arcod', CLICKHOUSE_USER: 'arcod', CLICKHOUSE_PASSWORD: 'arcod', CLICKHOUSE_DEFAULT_ACCESS_MANAGEMENT: '1' },
    healthcheck: { test: '["CMD-SHELL", "wget -qO- http://127.0.0.1:8123/ping | grep -q Ok"]', interval: '2s', timeout: '2s', retries: 30 },
    // B135/B137: a fresh volume has no tables. The official image executes
    // every *.sql in /docker-entrypoint-initdb.d on first start, and the build
    // writes one combined DDL file to .arcod/build/clickhouse/initdb beside
    // this compose file, so the first `up` on an empty volume creates every
    // service's tables without a manual step. An existing volume is already
    // initialized: a changed schema is applied by `arcod migrate --olap-url`
    // (the initdb hook runs only once).
    volumes: ['clickhousedata:/var/lib/clickhouse', './clickhouse/initdb:/docker-entrypoint-initdb.d:ro'],
    // The container creates its user from the same fixed local credentials the
    // other stores use, so the service must name them too: the adapter sends
    // x-clickhouse-user/key, and ClickHouse refuses an anonymous request from
    // outside its own container (B95.5 — compose healthy end to end).
    appEnv: ({ host, port }) => ({
      CLICKHOUSE_URL: 'http://' + host + ':' + port,
      CLICKHOUSE_USER: 'arcod',
      CLICKHOUSE_PASSWORD: 'arcod',
    }),
    // B95.3: the adapter ships with the service (src/emit/olap-runtime.ts), so
    // the bind is served, not refused: append/select/sql reach this container
    // over HTTP 8123 and /healthz probes it with SELECT 1.
  },
  prometheus: {
    name: 'prometheus',
    capability: 'metrics',
    image: 'prom/prometheus:v2.54.1',
    port: 9090,
    healthcheck: { test: '["CMD-SHELL", "wget -qO- http://127.0.0.1:9090/-/healthy | grep -qi healthy"]', interval: '5s', timeout: '3s', retries: 30 },
    volumes: ['promdata:/prometheus'],
    appEnv: ({ host, port }) => ({ PROMETHEUS_URL: 'http://' + host + ':' + port }),
  },

  sentry: {
    name: 'sentry',
    options: ['dsn', 'environment'],
    secrets: ['SENTRY_DSN'],
    capability: 'errors',
    external: true,
    requires: ['dsn'],
    appEnv: ({ args }) => ({
      SENTRY_DSN: String(args.dsn ?? ''),
      SENTRY_ENVIRONMENT: String(args.environment ?? 'development'),
    }),
  },
  jaeger: {
    name: 'jaeger',
    capability: 'tracing',
    image: 'jaegertracing/all-in-one:1.62',
    port: 16686,
    extraPorts: [4318, 4317],
    env: { COLLECTOR_OTLP_ENABLED: 'true' },
    healthcheck: { test: '["CMD-SHELL", "wget -qO- http://127.0.0.1:16686/ | head -c 100 >/dev/null"]', interval: '5s', timeout: '3s', retries: 30 },
    appEnv: ({ host, port }) => ({
      OTEL_EXPORTER_OTLP_ENDPOINT: 'http://' + host + ':4318',
      JAEGER_UI: 'http://' + host + ':' + port,
    }),
  },
  grafana: {
    name: 'grafana',
    capability: 'dashboards',
    image: 'grafana/grafana:11.2.0',
    port: 3000,
    env: { GF_AUTH_ANONYMOUS_ENABLED: 'true', GF_AUTH_ANONYMOUS_ORG_ROLE: 'Admin', GF_USERS_DEFAULT_THEME: 'dark' },
    healthcheck: { test: '["CMD-SHELL", "wget -qO- http://127.0.0.1:3000/api/health | grep -q ok"]', interval: '5s', timeout: '3s', retries: 40, startPeriod: '10s' },
    volumes: ['grafanadata:/var/lib/grafana'],
    appEnv: ({ host, port }) => ({ GRAFANA_URL: 'http://' + host + ':' + port }),
  },
  vault: {
    name: 'vault',
    secrets: ['VAULT_TOKEN'],
    options: ['path', 'store'],
    capability: 'secrets',
    image: 'hashicorp/vault:1.18',
    port: 8200,
    command: ['server', '-dev', '-dev-root-token-id=root'],
    env: { VAULT_DEV_LISTEN_ADDRESS: '0.0.0.0:8200', VAULT_ADDR: 'http://127.0.0.1:8200' },
    healthcheck: { test: '["CMD-SHELL", "vault status >/dev/null 2>&1 || exit 1"]', interval: '3s', timeout: '3s', retries: 30 },
    appEnv: ({ host, port }) => ({ VAULT_ADDR: 'http://' + host + ':' + port, VAULT_TOKEN: 'root' }),
  },
};

// A built-in that declares nothing takes nothing: a typo in a binding is then
// a warning, not a silent no-op. A plugin provider without an args map stays
// undefined above and is exempt.
//
// `image` is the one argument every provider with a container reads: the
// compose emitter pins the container to it instead of the built-in tag. It
// used to work without being declared, so W035 advised against the one
// argument the emitter honoured. `version` stays where terraform reads it.
for (const spec of Object.values(PROVIDERS)) {
  if (!spec.options) spec.options = [];
  if (spec.image && !spec.options.includes('image')) spec.options.push('image');
}

export function providerFor(name: string): ProviderSpec | null {
  // hasOwn first: the name comes from a service's `uses` clause, and a
  // prototype member would read as a real provider.
  return Object.hasOwn(PROVIDERS, name) ? PROVIDERS[name] : null;
}

export function providerNames(): string[] {
  return Object.keys(PROVIDERS).sort();
}

// Which capability each provider can satisfy, for diagnostics.
export function providerImplements(spec: ProviderSpec, capability: string): boolean {
  const name = capability.includes('.') ? capability.split('.').pop()! : capability;
  return spec.capability === name || (spec.extraCapabilities ?? []).includes(name);
}

export function providersForCapability(capability: string): string[] {
  const name = capability.includes('.') ? capability.split('.').pop()! : capability;
  return Object.values(PROVIDERS)
    .filter((spec) => providerImplements(spec, name))
    .map((spec) => spec.name)
    .sort();
}
