# Vigor Comercial Lda — sistema inicial de mensagens

Este projeto é uma **base técnica inicial**, com painel web, criação de campanhas e fila de envio que respeita automaticamente:
- Segunda a sexta-feira: 08:00–19:00
- Sábado: 09:30–13:00
- Domingo: fechado

## Requisitos
- Node.js 20 ou superior
- Credenciais de envio dos fornecedores (Meta WhatsApp Cloud API, Twilio para SMS e servidor SMTP para email)

## Instalação
1. Descompacte o ZIP.
2. Abra a pasta no terminal.
3. Execute `npm install`.
4. Copie `.env.example` para `.env`, defina `ADMIN_USER` e uma palavra-passe longa e única em `ADMIN_PASSWORD`, e preencha as credenciais dos fornecedores que vai usar.
5. Ajuste `TIME_ZONE` para o fuso horário oficial da empresa:
   - `Europe/Lisbon` para Portugal
   - `Africa/Maputo` para Moçambique
6. Execute `npm start`.
7. Abra `http://localhost:3000`.

Execute `npm test` para validar as regras de cancelamento.

## Integrações necessárias
- **WhatsApp:** configurar uma aplicação Meta Business, WhatsApp Business Platform/Cloud API, número empresarial e token. O número mostrado no painel (+351 913 678 209) é a identificação de contacto; o envio pela API exige o `WHATSAPP_PHONE_NUMBER_ID` e credenciais próprias.
- **SMS:** criar conta Twilio e configurar SID, token e número remetente. Pode substituir Twilio por um operador local/português.
- **E-mail:** configurar credenciais SMTP do serviço de e-mail da empresa.
- Para opt-out automático, configurar no Meta o callback `https://<domínio>/webhooks/whatsapp` e os valores `WHATSAPP_APP_SECRET` e `WHATSAPP_VERIFY_TOKEN`; no Twilio, configurar o webhook de mensagens recebidas para `https://<domínio>/webhooks/twilio/sms` por POST e definir `TWILIO_WEBHOOK_URL` exatamente com esse URL. Ambos os webhooks verificam as assinaturas do fornecedor.
- O envio de e-mail exige `PUBLIC_BASE_URL` com a origem HTTPS pública (por exemplo, `https://mensagens.example.com`). Cada e-mail inclui link de confirmação e cabeçalhos de cancelamento com suporte a one-click. O GET do link apenas apresenta a confirmação; o cancelamento ocorre no POST.

## Importante antes de produção
- O código é um protótipo funcional de arranque, não um serviço de produção pronto para grandes volumes.
- O painel e todas as rotas da API exigem autenticação HTTP Basic configurada por `ADMIN_USER` e `ADMIN_PASSWORD`. Use HTTPS e limitação de tentativas no proxy reverso em produção; não exponha estas credenciais por HTTP.
- A fila e os registos usam `data.json`; para produção, use uma base de dados e uma fila persistente (ex.: PostgreSQL + Redis/BullMQ), autenticação individual e permissões, limites de envio, monitorização, backups e proteção contra duplicados.
- O processo atual envia um destinatário de cada vez, a cada ciclo de 30 segundos. Não é adequado para campanhas de grande escala sem melhorias.
- O envio por WhatsApp está sujeito às regras da Meta; mensagens iniciadas pela empresa fora da janela de atendimento do cliente podem exigir modelos aprovados. O horário comercial configurado neste sistema não substitui as regras da plataforma.
- O administrador pode registar cancelamentos por canal no painel. Além disso, respostas exatas `STOP`, `STOPALL`, `UNSUBSCRIBE`, `CANCEL`, `END`, `QUIT`, `PARAR`, `CANCELAR` ou `SAIR` são registadas pelos webhooks configurados. Os contactos são excluídos de novas campanhas e verificados antes de cada envio pendente. A configuração externa e o teste real dos webhooks continuam necessários antes de produção.
- Envie apenas para pessoas que deram consentimento e mantenha prova desse consentimento. Inclua identificação clara da empresa e respeite a legislação aplicável (incluindo RGPD quando aplicável).
- Nunca partilhe o ficheiro `.env` nem publique tokens ou palavras-passe.

## Personalização do logótipo
O painel apresenta o logótipo da empresa a partir de `public/logo.png`. Logótipo original incluído em public/logo.png. Para substituir a imagem, mantenha o nome `logo.png` e coloque o novo ficheiro nessa pasta. Exemplo de marcação:
`<img src="/logo.png" alt="Logótipo Vigor Comercial" style="width:100%;height:100%;object-fit:contain">`
e coloque o ficheiro `logo.png` dentro de `public/`.
