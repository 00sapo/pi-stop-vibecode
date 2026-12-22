---
name: budget-workflow
description: Workflow attivo quando /budget è impostato: modifiche a blocchi, niente heredoc, verifica finale con domande.
---

# Budget workflow

Quando `/budget <limite>` è attivo:

1. Non usare heredoc nei comandi bash (`<<EOF`, `<<-`, ...). Usa `write` per i file nuovi e `edit` per modificare.
2. Il totale delle righe aggiunte con `write` e `edit` nel turno non può superare `<limite>`: ogni chiamata che lo farebbe superare viene bloccata e il file torna allo stato precedente alla modifica. Il contatore si azzera all'inizio di ogni turno.
3. Modifiche grandi (più file o più del limite, quindi da spezzare in blocchi entro il limite):
   - prima crea solo le firme di funzioni e classi (parametri, tipi di ritorno, campi, interfacce) senza corpi;
   - fermati e chiedi conferma all'utente;
   - dopo la conferma scrivi i corpi delle funzioni (il turno successivo riparte con il budget azzerato).
4. Modifiche piccole (un file, poche righe, sotto il limite): crea funzioni e classi in un colpo solo.
5. Con `/budget` (non con `/budget-lazy`), a fine turno l'estensione genera `N = max(1, int(limite/20))` domande a risposta libera specifiche sul codice modificato: funzioni, classi, tipi, parametri e comportamenti concreti citati per nome. Le opzioni A-D restano interne alla correzione e non vengono mostrate. Le domande arrivano una alla volta, in prompt separati. Devi rispondere correttamente a ognuna; altrimenti il turno resta bloccato. Lo schermo del quiz appare subito a fine turno (bloccando l'input durante generazione e valutazione). Ctrl+C premuto due volte di fila durante il quiz chiude pi. Con `/budget-lazy` non c'è quiz.
6. Non usare subagent forniti da qualsiasi estensione (`Agent`, `SubagentWorkflow` o strumenti simili).
7. Non usare lo strumento `codemode`.
