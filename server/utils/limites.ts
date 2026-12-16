import type { H3Event } from 'h3'

/**
 * Limitation de fréquence, stockée en base (table `limite_requete`) pour survivre aux
 * redémarrages du conteneur.
 *
 * Une règle est une liste de fenêtres : « au plus `max` requêtes sur `secondes` ». La
 * requête est refusée dès qu'une fenêtre est pleine. Le comptage et l'enregistrement se
 * font sous un verrou consultatif par (bucket, clé) : deux requêtes simultanées ne
 * peuvent pas passer toutes les deux quand il ne reste qu'une place.
 */
export interface Fenetre {
  secondes: number
  max: number
}

export interface Verdict {
  ok: boolean
  /** Secondes avant qu'une place se libère dans la fenêtre la plus contraignante. */
  retryAfter: number
}

export async function limiter(
  bucket: string,
  cle: string,
  fenetres: Fenetre[],
  opts: { compterRefus?: boolean } = {},
): Promise<Verdict> {
  const plusLongue = Math.max(...fenetres.map((f) => f.secondes))
  const verdict = await tx(async (c) => {
    await c.query(`select pg_advisory_xact_lock(hashtextextended($1, 0))`, [`${bucket}:${cle}`])
    const { rows } = await c.query<{ created_at: Date }>(
      `select created_at from limite_requete
        where bucket = $1 and cle = $2 and created_at > now() - make_interval(secs => $3::float8)
        order by created_at desc`,
      [bucket, cle, plusLongue],
    )
    const maintenant = Date.now()
    let retryAfter = 0
    for (const f of fenetres) {
      const dansFenetre = rows.filter((r) => maintenant - r.created_at.getTime() < f.secondes * 1000)
      if (dansFenetre.length >= f.max) {
        // La place se libère quand la plus ancienne requête retenue sort de la fenêtre.
        const pivot = dansFenetre[f.max - 1]!.created_at.getTime()
        retryAfter = Math.max(retryAfter, Math.ceil((pivot + f.secondes * 1000 - maintenant) / 1000))
      }
    }
    const ok = retryAfter === 0
    if (ok || opts.compterRefus) {
      await c.query(`insert into limite_requete (bucket, cle) values ($1, $2)`, [bucket, cle])
    }
    return { ok, retryAfter: Math.max(retryAfter, ok ? 0 : 1) }
  })

  // Purge occasionnelle : rien n'est compté au-delà de 24 heures.
  if (Math.random() < 0.02) {
    db().query(`delete from limite_requete where created_at < now() - interval '1 day'`).catch(() => null)
  }
  return verdict
}

/** IP du client telle que nginx la transmet (X-Forwarded-For réécrit par le proxy). */
export function ipClient(event: H3Event): string {
  return getRequestIP(event, { xForwardedFor: true }) ?? 'inconnue'
}

/** Refus 429 avec en-tête Retry-After. Ne révèle rien sur l'existence d'un compte. */
export function refusTropDeRequetes(event: H3Event, retryAfter: number) {
  setResponseHeader(event, 'Retry-After', retryAfter)
  const minutes = Math.ceil(retryAfter / 60)
  return apiError(
    event,
    'RATE_LIMITED',
    `Trop de demandes depuis cette connexion. Réessayez dans ${minutes} minute${minutes > 1 ? 's' : ''}.`,
  )
}

/** Règles en vigueur, regroupées ici pour être relues d'un coup d'œil. */
export const LIMITES = {
  /** Réinitialisation, par IP : au-delà, réponse 429. */
  resetIp: [
    { secondes: 15 * 60, max: 5 },
    { secondes: 24 * 3600, max: 20 },
  ],
  /** Réinitialisation, par adresse visée : au-delà, aucun email, réponse inchangée. */
  resetEmail: [
    { secondes: 2 * 60, max: 1 },
    { secondes: 3600, max: 3 },
    { secondes: 24 * 3600, max: 5 },
  ],
  /** Tous comptes confondus : plafond d'emails de réinitialisation, contre une attaque répartie sur beaucoup d'IP. */
  resetGlobal: [{ secondes: 3600, max: 30 }],
  /** Connexion, par IP : au-delà, réponse 429 avant même d'interroger Supabase. */
  loginIp: [
    { secondes: 15 * 60, max: 20 },
    { secondes: 24 * 3600, max: 100 },
  ],
  /**
   * Second facteur (code TOTP ou code de récupération), par compte : n'importe qui avec
   * le mot de passe pourrait sinon essayer les codes à six chiffres en boucle.
   */
  deuxFacteursCompte: [
    { secondes: 15 * 60, max: 10 },
    { secondes: 24 * 3600, max: 30 },
  ],
  /** Renvoi d'invitation, par adresse visée (route réservée aux admins). */
  invitationEmail: [
    { secondes: 2 * 60, max: 1 },
    { secondes: 24 * 3600, max: 5 },
  ],
  /**
   * Formulaire de contact (P10), par IP : au-delà, réponse 429. Plus large que pour
   * l'admin : un diagnostic prend plusieurs minutes, et plusieurs participants peuvent
   * partager une IP (wifi d'un événement, d'une entreprise).
   */
  leadsIp: [
    { secondes: 3600, max: 20 },
    { secondes: 24 * 3600, max: 60 },
  ],
  /** Rapport par email, par adresse visée : au-delà, le rapport reste en ligne mais aucun email ne part. */
  leadsEmail: [
    { secondes: 3600, max: 3 },
    { secondes: 24 * 3600, max: 5 },
  ],
  /** Tous destinataires confondus : plafond d'emails de rapport, pour protéger le quota Resend. */
  leadsGlobal: [{ secondes: 3600, max: 300 }],
  /** Demande de suppression, par IP : au-delà, réponse 429. */
  suppressionIp: [
    { secondes: 15 * 60, max: 5 },
    { secondes: 24 * 3600, max: 20 },
  ],
  /** Demande de suppression, par adresse visée : au-delà, aucun email, réponse inchangée. */
  suppressionEmail: [
    { secondes: 2 * 60, max: 1 },
    { secondes: 3600, max: 3 },
    { secondes: 24 * 3600, max: 5 },
  ],
  /** Tous contacts confondus : plafond d'emails de confirmation de suppression. */
  suppressionGlobal: [{ secondes: 3600, max: 30 }],
} satisfies Record<string, Fenetre[]>
