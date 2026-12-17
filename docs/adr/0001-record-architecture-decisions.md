# ADR-0001: 設計判断を ADR として記録する

- Status: Accepted
- Date: 2026-12-17

## Context

Phenyl の同期アルゴリズムや互換性に関する判断は、これまでコードと一部の開発者の記憶にしか残っていなかった。属人化の解消が本プロジェクトの主要目的の一つである。

## Decision

重要な設計判断は `docs/adr/NNNN-title.md` に記録する。各 ADR は Status / Context / Decision / Consequences を持つ。判断を覆す場合は既存 ADR を編集せず、新しい ADR で Supersede する。

## Consequences

- 新しいメンテナーは「なぜそうなっているか」を ADR から辿れる。
- 判断の変更履歴が残る。
