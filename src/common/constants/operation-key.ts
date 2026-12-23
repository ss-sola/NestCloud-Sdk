/** 键作为不透明的大小写敏感标识；排除控制字符及重复头拼接使用的逗号。 */
export const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
