// ===== EA CRYPTO BEGIN =====
// 统一加密方案 v2：同一主密钥、同一 HKDF-SHA256 派生、同一 AES-256-GCM。
// 1) 记录里的 eaId 字段：每条记录随机盐 + 随机 IV；
// 2) KV 记录 key：盐和 IV 由 HMAC 从 EA ID 确定性派生（SIV 思路），
//    因此同一 EA ID 永远得到同一个 key，key 本身就是密文而不是哈希。
// 主密钥只存在于 Worker 的 Secret 里，源码和页面都不再包含它：
//   npx wrangler secret put EA_CRYPTO_SECRET
// 页面只拿密文，不解密也不展示 EA ID，所以不需要这份密钥。
// 派生方式与 v2 完全一致：同一个密钥值在升级前后算出的 key 和密文不变，
// 已有记录不需要迁移。
const EA_CRYPTO_SECRET_PLACEHOLDER =
  "REPLACE_WITH_YOUR_OWN_64_HEX_MASTER_KEY";
const EA_CRYPTO_SECRET_MIN_LENGTH = 32;
let EA_CRYPTO_SECRET = "";
export const EA_CRYPTO_VERSION = 2;
const EA_CRYPTO_RECORD_PREFIX = "records/ea/e/";
const EA_CRYPTO_INFO_ENC = "bf6-ea-id-v2";
const EA_CRYPTO_INFO_MAC = "bf6-ea-mac-v2";
const EA_CRYPTO_INFO_KEY = "bf6-ea-key-v2";
const EA_CRYPTO_AAD = "bf6-ea-id-v2";
const EA_CRYPTO_SALT_BYTES = 16;
const EA_CRYPTO_IV_BYTES = 12;
// v1 旧格式参数：只用于兼容读取和迁移旧记录。
const EA_CRYPTO_V1_INFO_ENC = "bf6-ea-id-v1";
const EA_CRYPTO_V1_KEY_INFO = "bf6-kv-key-v1:";

const eaEncoder = new TextEncoder();
const eaDecoder = new TextDecoder();

function eaHexOf(bytes) {
  let hex = "";

  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, "0");
  }

  return hex;
}

function eaBytesOf(hex) {
  if (
    typeof hex !== "string" ||
    hex.length % 2 !== 0 ||
    /[^0-9a-f]/i.test(hex)
  ) {
    throw new Error("无效的加密数据");
  }

  const bytes = new Uint8Array(hex.length / 2);

  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }

  return bytes;
}

let eaHkdfKeyPromise = null;

function eaHkdfKey() {
  if (!eaHkdfKeyPromise) {
    eaHkdfKeyPromise = (async () => {
      try {
        return await crypto.subtle.importKey(
          "raw",
          eaEncoder.encode(EA_CRYPTO_SECRET),
          "HKDF",
          false,
          ["deriveKey"]
        );
      } catch (error) {
        eaHkdfKeyPromise = null;
        throw error;
      }
    })();
  }

  return eaHkdfKeyPromise;
}

// 由主密钥 + 盐 + info 派生 AES-256-GCM key。
async function eaCipherKey(salt, info) {
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt,
      info: eaEncoder.encode(info)
    },
    await eaHkdfKey(),
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

let eaMacKeyPromise = null;

// 同一个主密钥派生的 HMAC key，只用于确定性派生盐和 IV。
function eaMacKey() {
  if (!eaMacKeyPromise) {
    eaMacKeyPromise = (async () => {
      try {
        return await crypto.subtle.deriveKey(
          {
            name: "HKDF",
            hash: "SHA-256",
            salt: eaEncoder.encode("bf6-ea-v2"),
            info: eaEncoder.encode(EA_CRYPTO_INFO_MAC)
          },
          await eaHkdfKey(),
          { name: "HMAC", hash: "SHA-256", length: 256 },
          false,
          ["sign"]
        );
      } catch (error) {
        eaMacKeyPromise = null;
        throw error;
      }
    })();
  }

  return eaMacKeyPromise;
}

async function eaSign(text) {
  const signature = await crypto.subtle.sign(
    "HMAC",
    await eaMacKey(),
    eaEncoder.encode(text)
  );

  return new Uint8Array(signature);
}

// 由 EA ID 确定性派生盐和 IV：同一 EA ID 每次得到完全相同的值。
async function eaFixedSaltIv(eaId) {
  const salt = await eaSign(`${EA_CRYPTO_INFO_KEY}:salt:${eaId}`);
  const iv = await eaSign(`${EA_CRYPTO_INFO_KEY}:iv:${eaId}`);

  return {
    salt: salt.slice(0, EA_CRYPTO_SALT_BYTES),
    iv: iv.slice(0, EA_CRYPTO_IV_BYTES)
  };
}

function eaRandomSaltIv() {
  return {
    salt: crypto.getRandomValues(
      new Uint8Array(EA_CRYPTO_SALT_BYTES)
    ),
    iv: crypto.getRandomValues(
      new Uint8Array(EA_CRYPTO_IV_BYTES)
    )
  };
}

async function eaEncrypt(plain, salt, iv, info, aad) {
  const algorithm = { name: "AES-GCM", iv };

  if (aad) algorithm.additionalData = eaEncoder.encode(aad);

  const cipher = await crypto.subtle.encrypt(
    algorithm,
    await eaCipherKey(salt, info),
    eaEncoder.encode(plain)
  );

  return new Uint8Array(cipher);
}

async function eaDecrypt(cipher, salt, iv, info, aad) {
  const algorithm = { name: "AES-GCM", iv };

  if (aad) algorithm.additionalData = eaEncoder.encode(aad);

  const plain = await crypto.subtle.decrypt(
    algorithm,
    await eaCipherKey(salt, info),
    cipher
  );

  return eaDecoder.decode(plain);
}

// 加密 EA ID：随机盐/IV 用于记录字段，确定性盐/IV 用于 KV key。
async function eaSeal(eaId, salt, iv) {
  const plain = String(eaId || "").trim();

  if (!plain) return null;

  const cipher = await eaEncrypt(
    plain,
    salt,
    iv,
    EA_CRYPTO_INFO_ENC,
    EA_CRYPTO_AAD
  );

  return {
    eaIdCipher: eaHexOf(cipher),
    eaIdSalt: eaHexOf(salt),
    eaIdIv: eaHexOf(iv),
    eaIdEncVersion: EA_CRYPTO_VERSION
  };
}

// 解密记录里的 EA ID；v1 旧格式仍然可以读。
export async function eaOpen(record) {
  if (
    !record ||
    !record.eaIdCipher ||
    !record.eaIdSalt ||
    !record.eaIdIv
  ) {
    return "";
  }

  const version = Number(record.eaIdEncVersion) || 1;

  try {
    return await eaDecrypt(
      eaBytesOf(record.eaIdCipher),
      eaBytesOf(record.eaIdSalt),
      eaBytesOf(record.eaIdIv),
      version >= 2
        ? EA_CRYPTO_INFO_ENC
        : EA_CRYPTO_V1_INFO_ENC,
      version >= 2 ? EA_CRYPTO_AAD : ""
    );
  } catch {
    return "";
  }
}

// KV 记录 key：确定性加密后的 EA ID，同一 EA ID 永远得到同一个 key。
export async function eaRecordKey(eaId) {
  const plain = String(eaId || "").trim();

  if (!plain) return "";

  const { salt, iv } = await eaFixedSaltIv(plain);
  const sealed = await eaSeal(plain, salt, iv);

  return sealed
    ? `${EA_CRYPTO_RECORD_PREFIX}${sealed.eaIdCipher}`
    : "";
}

// v1 旧 key（HMAC 哈希）：只用来兼容删除尚未迁移的旧记录。
export async function eaLegacyRecordKey(eaId) {
  const key = await crypto.subtle.importKey(
    "raw",
    eaEncoder.encode(EA_CRYPTO_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    eaEncoder.encode(
      `${EA_CRYPTO_V1_KEY_INFO}${String(eaId || "").trim()}`
    )
  );

  return `records/ea/h/${eaHexOf(
    new Uint8Array(signature)
  )}`;
}

// 把记录里的明文 eaId 换成 v2 密文，并清掉旧字段。
export async function eaSealRecord(record, eaId) {
  const next = { ...record };

  delete next.eaId;
  delete next.identifier;
  delete next.eaIdCipher;
  delete next.eaIdSalt;
  delete next.eaIdIv;
  delete next.eaIdEncVersion;

  const { salt, iv } = eaRandomSaltIv();
  const sealed = await eaSeal(eaId, salt, iv);

  return sealed ? { ...next, ...sealed } : next;
}

// 每个请求开始时注入 Secret（一次部署内值恒定），并清掉按旧值缓存的派生 key，
// 避免换密钥后继续沿用上一个密钥算出的缓存。
export function eaConfigure(env) {
  const next = String((env && env.EA_CRYPTO_SECRET) || "").trim();

  if (next !== EA_CRYPTO_SECRET) {
    EA_CRYPTO_SECRET = next;
    eaHkdfKeyPromise = null;
    eaMacKeyPromise = null;
  }

  return eaConfigured();
}

export function eaConfigured() {
  return (
    EA_CRYPTO_SECRET.length >= EA_CRYPTO_SECRET_MIN_LENGTH &&
    EA_CRYPTO_SECRET !== EA_CRYPTO_SECRET_PLACEHOLDER
  );
}
// ===== EA CRYPTO END =====

export function isEncryptedRecordKey(name) {
  if (
    typeof name !== "string" ||
    !name.startsWith(EA_CRYPTO_RECORD_PREFIX)
  ) {
    return false;
  }

  const suffix = name.slice(EA_CRYPTO_RECORD_PREFIX.length);

  return (
    /^[0-9a-f]+$/.test(suffix) &&
    suffix.length % 2 === 0 &&
    suffix.length >= 2 * (1 + EA_CRYPTO_SALT_BYTES)
  );
}
