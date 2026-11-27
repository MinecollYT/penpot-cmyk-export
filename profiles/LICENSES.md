# ICC-Profile: Herkunft und Lizenzen

Für alle Profile in diesem Ordner gilt nicht die Lizenz dieses Repositories, sondern die jeweils genannte Lizenz des Rechteinhabers.

Alle Dateien in diesem Ordner sind unverändert (Bytes identisch zum Download, Originaldateiname).
Sie dürfen nicht verändert und nicht verkauft werden. Das Plugin lädt sie nur zur Farbumrechnung
und bettet das gewählte Profil unverändert in exportierte PDF- und TIFF-Dateien ein.

Bezugsquelle der Idealliance-, VIGC- und JPMA-Dateien: ICC Profile Registry, https://registry.color.org/profile-registry/
(Download jeweils `https://registry.color.org/profile-registry/profiles/<Dateiname>`, abgerufen am 2026-11-27).

## Idealliance (Copyright X-Rite, Inc.)

| Datei | Druckbedingung | SHA-256 |
|---|---|---|
| GRACoL2013_CRPC6.icc | GRACoL 2013 (CRPC6) | 4ebbfad6bc9cfc033fdafdd8ac5df8159208932cb16d9a6596d349ae7ab50443 |
| GRACoL2013UNC_CRPC3.icc | GRACoL 2013 Uncoated (CRPC3) | 0c0d5b0893c6637244a1d47108e50046c7e570c296dcf639aaa04ce2f884265c |
| SWOP2013C3_CRPC5.icc | SWOP 2013 Grade 3 (CRPC5) | 01123776855855378ed540228875458dfe88fca233a14d5b537800353c04faaf |
| GRACoL2006_Coated1v2.icc | GRACoL 2006 Coated #1 | 7f822b354f3f4081e3b1dadd381c9f16d583257d1574e583be7d0e3433a6b45b |
| SWOP2006_Coated3v2.icc | SWOP 2006 Grade 3 | 27dc90dbeb399b76c0f91a6b387fe30c38939f034d2500712f3c43094be15e3b |
| SWOP2006_Coated5v2.icc | SWOP 2006 Grade 5 | 0ac00fe6f03901bfd06ef70e72ec2c55fa3c043c6c34c0b6d70f06cc7a40a822 |

Lizenz (aus dem Copyright-Tag der 2013er-Profile):

> Copyright X-Rite, Inc. This profile is made available by IDEAlliance, with permission of X-Rite, Inc.,
> and may be used, embedded, exchanged, included in commercial software and shared without restriction.
> It may not be altered without written permission of IDEAlliance except for single site use.

Lizenz (aus dem Copyright-Tag der 2006er-Profile und laut ICC-Registry für alle oben):

> Copyright X-Rite, Inc.. This profile is made available by IDEAlliance, with permission of X-Rite, Inc.,
> and may be used, embedded, exchanged, and shared without restriction. It may not be altered, or sold
> without written permission of IDEAlliance.

## VIGC (Copyright X-Rite, Inc.)

| Datei | Druckbedingung | SHA-256 |
|---|---|---|
| Coated_Fogra39L_VIGC_300.icc | FOGRA39L, gestrichen, 300 % | 6df43849a84d2632e7900a125f657bd09364ed56775bc4740c1e39a5492d47e3 |
| Uncoated_Fogra47L_VIGC_300.icc | FOGRA47L, ungestrichen, 300 % | b5b883dd85bb74a9ccf6c6660ecd85be3b7303b89fb4f6ae582d402aa82f55f1 |

Lizenz laut ICC-Registry:

> This profile is made available by VIGC, with permission of X-rite, and may be used, embedded,
> exchanged, and shared without restriction. It may not be altered or sold without written permission of VIGC.

## Japan Printing Machinery Association, JPMA (Copyright X-Rite, Inc.)

| Datei | Druckbedingung | SHA-256 |
|---|---|---|
| JapanColor2011Coated.icc | Japan Color 2011 Coated | 73202ea802e57a63a0be05ed993fde8e4d51cc436120e6c47815ce785ff42916 |

Lizenz laut ICC-Registry:

> This profile is made available by JPMA, with permission of X-Rite, Incorporated and may be used, embedded,
> exchanged, and shared without restriction. However, it may not be altered, or sold (whether standing alone
> or incorporated into commercial products) without written permission of X-Rite.

## ECI Offset 2008/2009 (Heidelberger Druckmaschinen AG, herausgegeben von der European Color Initiative)

Für diese Profile gilt nicht die Lizenz dieses Repositories, sondern die Lizenz des Rechteinhabers (siehe unten).
Dateien unverändert, Originalname. Bezug: ECI-Downloadseite https://www.eci.org/doku.php?id=en:downloads
(ECI_Offset_2009.zip bzw. ECI_Offset_2008.zip, abgerufen am 2026-11-27).

### Unter der HEIDELBERG-Lizenz

Lizenztext vollständig in [LICENSE-HEIDELBERG.txt](LICENSE-HEIDELBERG.txt), wörtlich aus dem Debian-Paket icc-profiles
(debian/copyright, Abschnitt „License: HEIDELBERG“, https://metadata.ftp-master.debian.org/changelogs/non-free/i/icc-profiles/stable_copyright).
Die ECI-Downloads enthalten selbst keine Lizenzdatei, die Zuordnung der Dateien stammt aus derselben debian/copyright
(Copyright 2000-2006 Heidelberger Druckmaschinen AG). Bedingungen: Lizenztext immer mitliefern, Profil unverändert,
keine Vergütung für die Weitergabe, Bündelung mit Software erlaubt. Wer das Plugin weitergibt, muss LICENSE-HEIDELBERG.txt mitgeben.

| Datei | Quelle | SHA-256 |
|---|---|---|
| ISOcoated_v2_eci.icc | ECI_Offset_2009.zip | 128dc02f7246cc3807af0323695379f64151a8f27a587736acc59f8b6ce894b8 |
| ISOcoated_v2_300_eci.icc | ECI_Offset_2009.zip | c6b4b62f0726243742eced8b9669476a6be89e581f50a7600ed8b6fcbb9cdab8 |
| ISOuncoatedyellowish.icc | ECI_Offset_2009.zip | 1da8611a83588453251ce6486d82ed08374e749fb04953301d3beea9b130bea8 |
| SC_paper_eci.icc | ECI_Offset_2009.zip | 9186e6a54241a309d9058ce325bb06692bbd42180b4f06556ea35d7c5cd15599 |
| ISOuncoated.icc | ECI_Offset_2008.zip (in 2009 nicht enthalten) | 31f80330a66c64eba38be40ac74e122a308787654a0683cbdc504dbbdcd8fd3e |
| ISOwebcoated.icc | ECI_Offset_2008.zip (in 2009 nicht enthalten) | c0895beb08e515ed8e624ae44717be22261e0ca00e0b7b92e3615e94ab02eae5 |

### Unter der ECI-Lizenz (PSO 2008/2009)

Debian ordnet diese Dateien der Lizenz „ECI“ zu (Copyright 2000-2009 Heidelberger Druckmaschinen AG). Derselbe Text steht
im Copyright-Tag jeder dieser Profildateien:

> This profile is made available by ECI European Color Initiative, with permission of Heidelberger Druckmaschinen AG,
> and may be used, embedded, exchanged, and shared without restriction. It may not be altered or sold without written
> permission of ECI European Color Initiative.

| Datei | Druckbedingung | SHA-256 |
|---|---|---|
| PSO_Coated_NPscreen_ISO12647_eci.icc | PSO Coated NPscreen | 7796dc87f29cdf6d0713ad6525f907aa67e8c689c661e5faecba1925386a465e |
| PSO_Coated_300_NPscreen_ISO12647_eci.icc | PSO Coated 300% NPscreen | eaa813234aee3fbe68d7d63d58a74ba059d1519e80156998459114445b7f8ac0 |
| PSO_Uncoated_ISO12647_eci.icc | PSO Uncoated | e170a59fbf26e7845c62b07e95901b1ef3335a664c03e7ef48ddb84fa08337be |
| PSO_Uncoated_NPscreen_ISO12647_eci.icc | PSO Uncoated NPscreen | 90ef36ef0f26aa9b645971c5158a482bf028fcf84e5b83a582e9b6d092967d24 |
| PSO_LWC_Improved_eci.icc | PSO LWC Improved | 7f3702cc1a6fecf918628e5eb9e6beb67e48acfd5e2264ba57ee81df2a25923f |
| PSO_LWC_Standard_eci.icc | PSO LWC Standard | db5051824b520cecaa265cccde06c363467524545d87452114b88159b6e4a5c6 |

## Nicht enthalten

Diese Profile stehen in der Auswahl mit dem Zusatz „selbst laden“. Ihre Lizenz erlaubt die Weitergabe
nicht. Nutzer laden sie beim Anbieter und wählen die Datei im Plugin aus.

- PSO Coated v3 (FOGRA51), PSO Uncoated v3 (FOGRA52), ECI: „It may not be distributed, sold or altered
  without written permission of ECI European Color Initiative.“ Bezug: https://www.eci.org/doku.php?id=en:downloads
- Ebenfalls draußen: PSO_MFC_Paper_eci und PSO_SNP_Paper_eci (Lizenz wie oben erlaubend, nur bewusst nicht gebündelt, Spezialpapiere, je 1,8 MB).
- Adobe-Profile (Coated FOGRA39, Coated GRACoL 2006, Web Coated SWOP 2006 Grade 3/5, U.S. Web Uncoated,
  Japan Color 2001 Coated/Uncoated, 2002 Newspaper, 2003 Web Coated, Japan Web Coated (Ad)):
  Die Adobe-EULA erlaubt keine Weitergabe „when incorporated into or bundled with any application software“.
  Bezug: https://www.adobe.com/support/downloads/iccprofiles/iccprofiles_win.html bzw. iccprofiles_mac.html
