---
impacto: capacidade_nova
secao: adicionado
titulo: Suporte proativo avisa o tenant no WhatsApp quando a geração do site dá erro
---

Quando a geração de um site falha de vez, a FraLib agora avisa o Deskcomm com o evento `site_generation_failed` — e o suporte toma a iniciativa: o aviso entra numa outbox, o agente de suporte escreve a mensagem na hora (com o que foi detectado e o que já está sendo feito) e ela sai pelo número de suporte (85), a qualquer hora, sem esperar o tenant reclamar.

O aviso nunca promete reembolso nem estorno: só diz o que o sistema de fato fez — por exemplo, que uma nova tentativa automática já está agendada, quando ela existe. Sem tentativa agendada, o agente diz que está olhando e avisa quando resolver, sem inventar prazo.

Nada a fazer na atualização: a outbox nasce vazia, o cron `suporte-proativo` roda de 5 em 5 minutos e só age quando há aviso pendente. O evento depende da FraLib enviar `site_generation_failed` pelo webhook — sem ele, nada muda.
