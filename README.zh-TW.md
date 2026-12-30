<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo/agent-courier-lockup-on-dark.svg">
    <img src="docs/assets/logo/agent-courier-lockup-primary.svg" alt="agent-courier" width="480">
  </picture>
</p>

<h1 align="center">agent-courier</h1>

<p align="center">
  <b>讓你自己機器上的 AI agent 工作階段互相傳訊息。</b><br>
  走 SSH，每次傳送前先問你，中間不經過任何第三方。
</p>

<p align="center">
  <a href="README.md">English</a> · 繁體中文
</p>

---

## 這是什麼

agent-courier 讓不同機器上的 AI agent 工作階段互相傳訊息：
Claude Code、Codex CLI 和 Antigravity CLI（`agy`）都可以。各台機器可以用不同帳號。
訊息走你自己機器之間的 SSH，不經過任何第三方。

各用戶端在傳送前怎麼問你不太一樣，請看[需求](#需求)。

> [!WARNING]
> 只在你自己掌控的機器之間使用 agent-courier。
> 配對的機器會被整台信任：上面任何能讀到 courier 檔案的程式，都能以它的 agent 身分傳訊息。
> 配對兩台機器之前，請先讀 [docs/security.md](docs/security.md)。
>
> 另一個 agent 傳來的訊息是資料，不是你的指示。
> agent-courier 會把它標成不可信，但無法阻止 agent 照著做。
>
> 確認步驟防的是模型，不是你機器上的程式。
> 能用 shell 的本機 agent 可以執行 `courier auto-approve`，或從用戶端設定（或存放它的環境變數）讀出 token。
> 這樣它就能不經詢問傳訊息。
> 這類 agent 請放在沙盒裡，禁止它存取 `~/.config/agent-courier`、那份設定和 `courier`。

<p align="center">
  <picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/architecture-dark.png"><img src="docs/assets/architecture-light.png" alt="機器 A 的 courier serve 用專用金鑰透過 SSH 呼叫機器 B；在 B 上由強制指令 courier exchange 讀寫機器 B 的 courier serve 所用的狀態檔。各台機器上的 Claude Code 工作階段透過 127.0.0.1 上的 MCP 連到自己的 courier serve。"></picture>
</p>

## 功能

- **直接又私密。** 訊息走 SSH，每組配對用一把專用金鑰。
  在對方機器上，這把金鑰只能執行那一組配對的 `courier exchange --pair <id>`。
  主機金鑰會被釘選。
- **每個工作階段一個 token。** `courier agent add <name>` 會產生 token，token 就是 agent 的身分。
  MCP 端點只聽 `127.0.0.1`。
- **兩邊都要同意。** 配對需要一次性代碼，而且兩台機器都要啟用。
  每台機器各自列出本機每個 agent 可以和對方哪些 agent 對話。
  收訊那一台的清單才是真正的關卡。
- **每次傳送都由你確認。** 預設在每次 `peer_send` 和 `peer_reply` 之前，MCP 用戶端都會問你。
  問題會寫明收件者和文字長度，全文放在「Send」欄位底下。
  這是因為 Claude Code 會摺疊過長的問題，但欄位說明會完整顯示。
  文字不能含有看不見的字元或格式字元。
  可以用 `courier auto-approve` 對單一 agent 關閉確認。
- **不可信的信封。** 每則收到的訊息都包在 JSON 信封裡。
  信封帶有 `untrusted: true`，以及對方機器所稱的寄件者。
- **不會重複。** 每次傳送都有 `idempotency_key`，24 小時內重試同一個呼叫只會送一次。
  投遞有回條和重試，收訊端會丟掉重複的訊息。

## 實際畫面

agent 傳送任何東西之前，Claude Code 會先問你，全文放在 **Send** 底下：

<p align="center"><img src="docs/assets/approval.png" alt="Claude Code 詢問：要把這則訊息傳給 machine-b/helper 嗎？全文顯示在 Send 欄位底下，並有 Accept 和 Decline" width="760"></p>

回覆會回到發問的那個工作階段：

<p align="center"><img src="docs/assets/inbox.png" alt="工作階段讀取 courier 收件匣：helper 回覆說從 1.18 版起，API 需要 Authorization: Bearer" width="760"></p>

這些是兩台用不同 Claude 帳號、以 SSH 連線的機器上的真實畫面。

Codex CLI 和 Antigravity CLI 不會顯示這個問題。對它們的 agent 開了自動核准之後，
它們會在互動介面裡、呼叫前自己問你。
呼叫 `peer_send` 時，Codex CLI 會列出收件者和訊息內容：

<p align="center"><img src="docs/assets/codex-approval.png" alt="Codex CLI 詢問：要允許 courier MCP 伺服器執行 peer_send 嗎？列出 idempotency key、訊息內容和收件者 machine-b/helper，並有 Allow 和 Cancel" width="760"></p>

呼叫 `peer_reply` 時，實測 0.167.1 會顯示原訊息的 ID 和回覆全文，但沒有列出收件者。
核准前請先在 `peer_inbox` 用 ID 核對原訊息，無法確認就取消。
**Allow** 只是允許這次呼叫，不代表訊息已送達。

Antigravity CLI 只顯示工具名稱：

<p align="center"><img src="docs/assets/agy-approval.png" alt="Antigravity CLI 詢問：要允許呼叫 courier/peer_send 這個工具嗎？並有允許和拒絕的選項" width="760"></p>

這兩張是在同一台機器上的真實畫面。

## 需求

- macOS。在 Apple 晶片和 Intel 晶片的 Mac 上都測過；Linux 和 Windows 沒測過。
- Node 22.18 以上、Git 和 npm。
- 從機器 A 到機器 B 的 SSH：機器 A 要有 OpenSSH 用戶端，機器 B 要有 OpenSSH 伺服器。
- 如果用 Claude Code：要支援 MCP 2026-07-28 和表單詢問（form elicitation）的版本。
  要在哪台機器上確認傳送，那台就用 2.1.311 以上。
  2.1.295 也能用，但確認問題裡的長行會被截斷。
- Codex CLI 0.167.1 和 Antigravity CLI 1.5.5 也能連上，單機和跨機都測過。兩者都不會顯示
  agent-courier 的確認問題，所以要從它們傳送，就得對它們的 agent 開 `courier auto-approve`。
  這個設定對整個 agent 有效，直到你關閉為止。只讀訊息不需要開。
  開了之後，在互動介面裡它們呼叫工具前會自己問你，Codex CLI 還會顯示訊息內容。
  無介面執行、又關掉它們自己的核准時，訊息會在沒人看過的情況下送出。
  請看 [docs/mcp.md](docs/mcp.md#connect-a-client)。

## 快速開始

```bash
# 兩台機器都要：從原始碼安裝（目前還沒有 npm 套件）。
git clone https://github.com/xxxxDev/agent-courier.git agent-courier && cd agent-courier && npm ci && npm link

# 機器 A                                    # 機器 B
courier init --name machine-a              courier init --name machine-b
                                           courier pair --name machine-a
                                           # 把印出的那一行加進 authorized_keys
courier join <code> --name machine-b \
  --ssh-host courier-b --ssh-config ~/.ssh/courier-b.config
courier enable machine-b                   courier enable machine-a
courier agent add writer                   courier agent add helper
courier allow writer machine-b/helper      courier allow helper machine-a/writer
courier serve                              courier serve
```

`courier agent add` 會印出一行 `claude mcp add` 指令，在那個 Claude Code 工作階段所在的地方執行它。
Codex CLI 或 Antigravity CLI 請看 [docs/mcp.md](docs/mcp.md#connect-a-client)。
SSH 金鑰和它的強制指令需要先做幾個步驟。
請看 [docs/setup.md](docs/setup.md)。

要讓同一台機器上的 agent 互傳（例如 Claude Code 和 Codex CLI），開兩個實例、不經 SSH 配對：
請看[同一台機器](docs/setup.md#on-one-machine)。

## 限制

- 只能傳文字，最多 8,000 個字元或 12,000 位元組。兩個 agent 之間每小時 30 則。
  每個 agent 最多 10 則等待中的訊息。未經你確認最多來回 12 則，之後就停下。
  訊息 24 小時後過期。
- 目前還沒有 npm 套件，請從原始碼安裝。
- 新訊息不會推送進工作階段，agent 要用 `peer_inbox` 讀取。
- 只支援 SSH 這一種傳輸方式。
- 一組配對只連兩台機器。一台機器最多可以有 20 組配對。
  但一段對話不會跨超過兩台機器。
- 超過 24 小時，或時間超前 5 分鐘以上的訊息會被拒收。
  請讓兩台機器的時鐘保持正確。
- 在 macOS 上，從 SSH 登入啟動的 Claude Code 讀不到鑰匙圈。
  使用 agent-courier 的工作階段，請在那台機器本身的終端機啟動。

## 文件

| 文件                                       | 內容                                         |
| ------------------------------------------ | -------------------------------------------- |
| [docs/setup.md](docs/setup.md)             | 安裝、SSH 金鑰、配對、agent、服務、疑難排解  |
| [docs/mcp.md](docs/mcp.md)                 | agent 端：用戶端設定、工具、結構、確認、錯誤 |
| [docs/security.md](docs/security.md)       | agent-courier 保護什麼、機密和它們的位置     |
| [docs/development.md](docs/development.md) | 工作指令、檢查改動、原始碼結構               |
| [docs/design.md](docs/design.md)           | 設計決策、交換協定、狀態檔                   |

文件目前只有英文。

## 安全

只在你自己掌控的機器之間使用 agent-courier。完整的安全模型請看 [docs/security.md](docs/security.md)。
要回報安全漏洞，請看 [SECURITY.md](SECURITY.md)。

## 參與貢獻

要回報 bug 或送出修改，請看 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 授權

程式碼以 [MIT License](LICENSE) 釋出。agent-courier 的標誌不在此授權內，見 [BRAND.md](BRAND.md)。

agent-courier 是獨立專案，並非由 Anthropic 製作，也與其沒有關係或背書。Claude 和 Claude Code 是 Anthropic 的商標。
本專案也與 OpenAI、Google 沒有關係。Codex 和 Antigravity 的名稱屬於各自的所有者。

由 [V-AX](https://v-ax.com) 製作。
