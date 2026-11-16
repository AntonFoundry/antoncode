import type { Context } from '@deepseek-ai/cordis'
import { CredentialProvider } from '@deepseek-ai/dsh-credentials'
import type { CredentialInfo, CredentialKey, CredentialRecord, CredentialRecordInfo, CredentialRef, ResolvedCredential } from '@deepseek-ai/dsh-credentials'

/** Minimal credential provider for automatic route tests. */
export class MemoryCredentials extends CredentialProvider {
  constructor(ctx: Context, private readonly values: Record<string, string>) { super(ctx) }
  override resolve(ref: CredentialRef): Promise<ResolvedCredential | undefined> {
    const value = this.values[ref]
    return Promise.resolve(value === undefined ? undefined : { value, source: 'memory' })
  }
  override describe(_ref: CredentialRef): Promise<CredentialInfo> { throw new Error('not used') }
  override set(_ref: CredentialRef, _value: string): Promise<void> { throw new Error('not used') }
  override unset(_ref: CredentialRef): Promise<void> { throw new Error('not used') }
  override readRecord(_key: CredentialKey): Promise<CredentialRecord | undefined> { throw new Error('not used') }
  override describeRecord(_key: CredentialKey): Promise<CredentialRecordInfo> { throw new Error('not used') }
  override listRecords(): Promise<[]> { throw new Error('not used') }
  override modifyRecord(_key: CredentialKey, _mutate: (current: CredentialRecord | undefined) => Promise<CredentialRecord | undefined>): Promise<CredentialRecord | undefined> { throw new Error('not used') }
  override deleteRecord(_key: CredentialKey): Promise<void> { throw new Error('not used') }
}
