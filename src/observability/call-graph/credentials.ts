import type { LiveNode } from '../transport/types';

const CREDENTIAL =
  /password|passwd|passphrase|pwd$|token|cookie|authorization|credential|secret|(?:api|private|access|signing|client|encryption|master|auth|session|redis|aes|rsa|crypto|controlplane)key|signature|(?:sessionid|csrf|xsrf|bearer)$|^(?:auth|xauth|xkey|session|sid|otp|pin|pincode|verifycode|verificationcode)$|密码|口令|密钥|令牌/i;

export function credential(key: string) {
  return CREDENTIAL.test(key.replace(/[-_.\s[\]]/g, ''));
}

// 只保留普通形参中的敏感位置。参数名和源码不进入目录、事件或公开协议。
const positions = new WeakMap<LiveNode, number[]>();
export function rememberCredentialPositions(node: LiveNode, source: string) {
  const parameters = /^[^(]*\(([^()]*)\)/.exec(source)?.[1];
  if (!parameters) return;
  const indexes: number[] = [];
  for (const [index, part] of parameters.split(',').entries()) {
    const name = part.trim();
    if (!/^[\w$]+$/.test(name)) break;
    if (credential(name)) indexes.push(index);
  }
  if (indexes.length) positions.set(node, indexes);
}

export function credentialPositions(node: LiveNode) {
  return positions.get(node);
}
