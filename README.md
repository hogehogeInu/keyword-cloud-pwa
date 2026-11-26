# Keyword Cloud（PWA版）

RSS と API からキーワードを集めてワードクラウドにするアプリです。サーバーはなく、データはすべて端末内の SQLite（OPFS）に保存されます。

## 使い方

- **iPhone**：Safari で開く → 共有 → 「ホーム画面に追加」（「Webアプリとして開く」をオン）
- **Android**：Chrome で開く → メニュー → 「アプリをインストール」

## できること

- 取得元（RSS / Atom / RDF、Qiita API、汎用 JSON API）の登録と、手動・タイマーでの取得
- ワードクラウド（期間、日本時間の日付指定、前日・翌日の移動、種別・ホストの絞り込み）
- API ホスト別・RSS ホスト別の統計、取得の記録
- ユーザー辞書、SQLite ファイルの書き出し・読み込み、古いデータの削除

## 制約

- ブラウザから直接取得するため、**CORS を許可しているサイトだけ**取得できます（2026年11月時点で確認できたのは Qiita API と NHK の RSS）。
- タイマーはアプリを開いている間だけ動きます。閉じていた間の分は、次に開いたときに取得します。
- 同じ端末で複数のタブを同時に開くと、2 つ目以降は保存できません。

## 構成

| ファイル | 役割 |
|---|---|
| `index.html` / `style.css` / `js/main.js` | 画面 |
| `js/db-worker.js` / `js/db.js` | SQLite（WASM）を Worker で実行。保存先は OPFS SAHPool |
| `js/store.js` | スキーマと集計 |
| `js/fetcher.js` / `js/parsers.js` / `js/keywords.js` | 取得・解析・キーワード抽出 |
| `sw.js` / `manifest.webmanifest` | オフライン起動とインストール |

ビルド不要の静的ファイルだけで動きます。手元で試すときは `npx serve .` などで配信してください。

## ライセンス表記

- `vendor/sqlite3.mjs`, `vendor/sqlite3.wasm`：[SQLite](https://sqlite.org/)（パブリックドメイン）
- `vendor/wordcloud2.js`：[wordcloud2.js](https://github.com/timdream/wordcloud2.js)（MIT、`vendor/wordcloud2.LICENSE`）
