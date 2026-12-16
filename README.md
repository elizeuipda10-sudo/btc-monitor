# BTC Monitor Institucional
Somente monitoramento e alertas (BTCUSDT, Binance Futures, dados públicos). Não usa API Key da Binance, não executa ordens, não acessa saldo nem saques.

## Variáveis de ambiente (nunca no código)
- `TELEGRAM_BOT_TOKEN` — token do @BotFather
- `TELEGRAM_CHAT_ID` — seu chat id (envie /start ao bot e abra `https://api.telegram.org/bot<TOKEN>/getUpdates`)
- `APP_PASSWORD` — senha da página (usuário: qualquer). **Defina**, senão qualquer pessoa com o link altera seus níveis.
- `DATA_DIR` — pasta de dados (padrão `./data`)

## Rodar local
`npm install && TELEGRAM_BOT_TOKEN=... TELEGRAM_CHAT_ID=... npm start` → http://localhost:3000

## Deploy no Render
1. Suba a pasta para um repositório no GitHub (o `.gitignore` já exclui `.env` e `data`).
2. Render → New → Blueprint (usa `render.yaml`) ou Web Service (build `npm install`, start `npm start`).
3. Preencha as 3 variáveis em Environment.

## Limitações do plano gratuito (leia)
- **Não há garantia de 24h.** O serviço gratuito "dorme" após ~15 min sem requisições HTTP e para de monitorar. Um ping externo em `/health` (ex.: UptimeRobot, a cada 5 min) ajuda, mas não é garantido e pode contrariar limites do plano.
- Há reinicializações e deploys; a conexão com a Binance é refeita automaticamente (backoff até 30 s) e o histórico de volume é recarregado.
- **Disco efêmero:** no plano gratuito, `data/data.json` (níveis, alertas) **é apagado** a cada reinício/deploy. Para persistir de verdade: disco persistente do Render (plano pago, `DATA_DIR=/var/data`) ou trocar o armazenamento por um banco externo gratuito (Postgres/Upstash).
- Alertas durante o período em que o serviço estava parado não são recuperados.
- Se a Binance bloquear a região (erro 451), troque a região do serviço.

## Regras de alerta
Região = preço (ou faixa início–fim). Ao ativar, níveis já ultrapassados são ignorados (sem alertas retroativos).
Rompimento confirmado = candle de 5 min fechado além da região **e** volume ≥ média dos últimos 20 candles × fator configurável.
Falso rompimento = voltou para dentro da região antes da confirmação.
