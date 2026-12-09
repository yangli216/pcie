use serde_json::Value;
use std::sync::Mutex;
use std::time::Duration;
use tokio::sync::{oneshot, watch};
use tokio::time::Instant;
use uuid::Uuid;

#[derive(Default)]
pub(crate) struct RefillTemplates {
    current: Mutex<Option<Reception>>,
}

struct Reception {
    id: Uuid,
    trace_id: String,
    patient_id: String,
    visit_id: String,
    wake: watch::Sender<()>,
    pending: Option<Lookup>,
    last_expired: Option<Uuid>,
    lookup_sequence: u64,
    released_through: u64,
}

struct Lookup {
    id: Uuid,
    claim_deadline: Instant,
    reply_budget: Duration,
    deadline: watch::Sender<Instant>,
    delivered: bool,
    result: oneshot::Sender<Result<Option<Value>, &'static str>>,
}

struct LookupTicket {
    id: Uuid,
    sequence: u64,
    deadline: watch::Receiver<Instant>,
    result: oneshot::Receiver<Result<Option<Value>, &'static str>>,
}

pub(crate) struct Subscription {
    id: Uuid,
    wake: watch::Receiver<()>,
}

impl Subscription {
    pub(crate) async fn changed(&mut self) -> Result<(), watch::error::RecvError> {
        self.wake.changed().await
    }
}

#[derive(Debug, PartialEq)]
pub(crate) enum ReplyStatus {
    Accepted,
    Expired,
    Stale,
}

pub(crate) enum LookupOutcome {
    Received(Value),
    Empty,
    TimedOut { delivered: bool },
    Inactive,
}

impl RefillTemplates {
    pub(crate) fn receive(&self, identity: Option<(&str, &str, &str)>) -> Option<Uuid> {
        let mut current = self.current.lock().expect("refill template state");
        *current = identity.map(|(patient_id, visit_id, trace_id)| Reception {
            trace_id: trace_id.to_owned(),
            id: Uuid::new_v4(),
            patient_id: patient_id.to_owned(),
            visit_id: visit_id.to_owned(),
            wake: watch::channel(()).0,
            pending: None,
            last_expired: None,
            lookup_sequence: 0,
            released_through: 0,
        });
        current.as_ref().map(|owner| owner.id)
    }

    pub(crate) fn revoke(&self) -> Option<String> {
        self.current
            .lock()
            .expect("refill template state")
            .take()
            .map(|owner| owner.trace_id)
    }

    pub(crate) fn release_round(&self, id: Uuid, consultation_id: &str) -> Option<(String, u64)> {
        let mut current = self.current.lock().expect("refill template state");
        let owner = current.as_mut().filter(|owner| {
            owner.id == id && (owner.visit_id == consultation_id || owner.patient_id == consultation_id)
        })?;
        owner.pending = None;
        owner.released_through = owner.lookup_sequence;
        Some((owner.trace_id.clone(), owner.released_through))
    }

    fn is_live_lookup(&self, id: Uuid, sequence: u64) -> bool {
        self.current.lock().expect("refill template state").as_ref().is_some_and(|owner| {
            owner.id == id && owner.lookup_sequence == sequence && sequence > owner.released_through
        })
    }

    pub(crate) fn subscribe(&self, id: Uuid) -> Option<Subscription> {
        let current = self.current.lock().expect("refill template state");
        let owner = current.as_ref().filter(|owner| owner.id == id)?;
        let mut wake = owner.wake.subscribe();
        wake.mark_changed(); // A click can arrive before the SDK subscribes.
        Some(Subscription { id, wake })
    }

    pub(crate) fn claim(&self, subscription: &Subscription) -> Option<(Uuid, u64)> {
        let mut current = self.current.lock().expect("refill template state");
        let owner = current
            .as_mut()
            .filter(|owner| owner.id == subscription.id)?;
        let now = Instant::now();
        let lookup = owner
            .pending
            .as_mut()
            .filter(|req| req.claim_deadline > now && !req.delivered)?;
        lookup.delivered = true;
        lookup.deadline.send_replace(now + lookup.reply_budget);
        Some((lookup.id, owner.lookup_sequence))
    }

    pub(crate) fn send_failed(&self, subscription: &Subscription, id: Uuid) {
        let mut current = self.current.lock().expect("refill template state");
        if let Some(owner) = current.as_mut().filter(|owner| owner.id == subscription.id) {
            if let Some(lookup) = owner.pending.as_mut().filter(|lookup| lookup.id == id) {
                lookup.delivered = false;
                lookup.deadline.send_replace(lookup.claim_deadline);
                owner.wake.send_replace(());
            }
        }
    }

    fn begin(
        &self,
        id: Uuid,
        patient_id: &str,
        visit_id: &str,
        claim_budget: Duration,
        reply_budget: Duration,
    ) -> Option<LookupTicket> {
        let mut current = self.current.lock().expect("refill template state");
        let owner = current.as_mut().filter(|owner| {
            owner.id == id && owner.patient_id == patient_id && owner.visit_id == visit_id
        })?;
        if owner
            .pending
            .as_ref()
            .is_some_and(|lookup| *lookup.deadline.borrow() > Instant::now())
        {
            return None;
        }
        let (tx, result) = oneshot::channel();
        let lookup_id = Uuid::new_v4();
        let claim_deadline = Instant::now() + claim_budget;
        let (deadline_tx, deadline) = watch::channel(claim_deadline);
        owner.lookup_sequence += 1;
        owner.pending = Some(Lookup {
            id: lookup_id,
            claim_deadline,
            reply_budget,
            deadline: deadline_tx,
            result: tx,
            delivered: false,
        });
        owner.wake.send_replace(());
        Some(LookupTicket {
            id: lookup_id,
            sequence: owner.lookup_sequence,
            deadline,
            result,
        })
    }

    pub(crate) async fn request(
        &self,
        id: Uuid,
        patient_id: &str,
        visit_id: &str,
        claim_budget: Duration,
        reply_budget: Duration,
    ) -> Result<LookupOutcome, &'static str> {
        let Some(mut ticket) = self.begin(id, patient_id, visit_id, claim_budget, reply_budget)
        else {
            return Ok(LookupOutcome::Inactive);
        };
        loop {
            let deadline = *ticket.deadline.borrow_and_update();
            tokio::select! {
                biased;
                result = &mut ticket.result => {
                    return match result {
                        Ok(_) if !self.is_live_lookup(id, ticket.sequence) => Ok(LookupOutcome::Inactive),
                        Ok(Ok(Some(template))) => Ok(LookupOutcome::Received(template)),
                        Ok(Ok(None)) => Ok(LookupOutcome::Empty),
                        Ok(Err(error)) => Err(error),
                        Err(_) => Ok(LookupOutcome::Inactive),
                    };
                }
                _ = ticket.deadline.changed() => continue,
                _ = tokio::time::sleep_until(deadline) => {
                    let mut current = self.current.lock().expect("refill template state");
                    if let Some(owner) = current.as_mut().filter(|owner| owner.id == id) {
                        if let Some(pending) = owner.pending.as_ref().filter(|lookup| lookup.id == ticket.id) {
                            if *pending.deadline.borrow() <= Instant::now() {
                                let delivered = pending.delivered;
                                owner.last_expired = Some(pending.id);
                                owner.pending = None;
                                return Ok(LookupOutcome::TimedOut { delivered });
                            }
                        }
                    }
                    // Claim, response, or invalidation won the race with this timer.
                }
            }
        }
    }

    pub(crate) fn reply(
        &self,
        id: Uuid,
        lookup_id: Uuid,
        result: Result<Option<Value>, &'static str>,
    ) -> ReplyStatus {
        let mut current = self.current.lock().expect("refill template state");
        let Some(owner) = current.as_mut().filter(|owner| owner.id == id) else {
            return ReplyStatus::Stale;
        };
        if owner.last_expired == Some(lookup_id) {
            return ReplyStatus::Expired;
        }
        let Some(lookup) = owner
            .pending
            .as_ref()
            .filter(|lookup| lookup.id == lookup_id && lookup.delivered)
        else {
            return ReplyStatus::Stale;
        };
        if *lookup.deadline.borrow() <= Instant::now() {
            return ReplyStatus::Expired;
        }
        if owner
            .pending
            .take()
            .expect("matched refill lookup")
            .result
            .send(result)
            .is_ok()
        {
            ReplyStatus::Accepted
        } else {
            ReplyStatus::Stale
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn refill_template_query_reaches_only_one_matching_early_or_late_subscriber() {
        for subscribe_early in [false, true] {
            let broker = RefillTemplates::default();
            let id = broker
                .receive(Some(("patient-a", "visit-a", "public-trace")))
                .unwrap();
            assert!(broker.subscribe(Uuid::new_v4()).is_none());
            let mut sub = subscribe_early.then(|| broker.subscribe(id).unwrap());
            let request = broker.request(
                id,
                "patient-a",
                "visit-a",
                Duration::from_secs(1),
                Duration::from_secs(6),
            );
            let sdk = async {
                let sub = sub.get_or_insert_with(|| broker.subscribe(id).unwrap());
                sub.changed().await.unwrap();
                let (lookup, _) = broker.claim(sub).unwrap();
                assert!(broker.claim(&broker.subscribe(id).unwrap()).is_none());
                let template = json!({"templateHtml":"合成原文"});
                assert_eq!(
                    broker.reply(Uuid::new_v4(), lookup, Ok(None)),
                    ReplyStatus::Stale
                );
                assert_eq!(
                    broker.reply(id, Uuid::new_v4(), Ok(None)),
                    ReplyStatus::Stale
                );
                assert_eq!(
                    broker.reply(id, lookup, Ok(Some(template.clone()))),
                    ReplyStatus::Accepted
                );
                assert_eq!(broker.reply(id, lookup, Ok(None)), ReplyStatus::Stale);
                template
            };
            let (result, template) = tokio::join!(biased; request, sdk);
            assert!(matches!(result, Ok(LookupOutcome::Received(value)) if value == template));
        }
    }

    #[tokio::test]
    async fn refill_template_timeouts_and_replaced_encounters_cannot_deliver_late_results() {
        let broker = RefillTemplates::default();
        let id = broker
            .receive(Some(("patient-a", "visit-a", "public-trace")))
            .unwrap();
        for (patient, visit) in [("patient-b", "visit-a"), ("patient-a", "visit-b")] {
            assert!(matches!(
                broker
                    .request(
                        id,
                        patient,
                        visit,
                        Duration::from_secs(2),
                        Duration::from_secs(6)
                    )
                    .await,
                Ok(LookupOutcome::Inactive)
            ));
        }
        let mut sub = broker.subscribe(id).unwrap();
        let short = broker.request(
            id,
            "patient-a",
            "visit-a",
            Duration::from_millis(15),
            Duration::from_millis(20),
        );
        let stale = async {
            sub.changed().await.unwrap();
            broker.claim(&sub).unwrap().0
        };
        let (timed_out, stale) = tokio::join!(biased; short, stale);
        assert!(matches!(
            timed_out,
            Ok(LookupOutcome::TimedOut { delivered: true })
        ));
        assert_eq!(broker.reply(id, stale, Ok(None)), ReplyStatus::Expired);
        let request = broker.request(
            id,
            "patient-a",
            "visit-a",
            Duration::from_secs(2),
            Duration::from_secs(6),
        );
        let replace = async {
            sub.changed().await.unwrap();
            let (pending, _) = broker.claim(&sub).unwrap();
            let next = broker
                .receive(Some(("patient-a", "visit-a", "public-trace")))
                .unwrap();
            assert_ne!(next, id);
            assert!(broker.subscribe(id).is_none());
            assert_eq!(broker.reply(id, pending, Ok(None)), ReplyStatus::Stale);
        };
        let (cancelled, ()) = tokio::join!(biased; request, replace);
        assert!(matches!(cancelled, Ok(LookupOutcome::Inactive)));
    }

    #[tokio::test]
    async fn unclaimed_lookup_uses_only_claim_window_even_after_a_failed_send() {
        for fail_send in [false, true] {
            let broker = RefillTemplates::default();
            let id = broker.receive(Some(("p", "v", "public-trace"))).unwrap();
            let request = broker.request(
                id,
                "p",
                "v",
                Duration::from_millis(5),
                Duration::from_secs(6),
            );
            let fail = async {
                if fail_send {
                    let sub = broker.subscribe(id).unwrap();
                    let (lookup, _) = broker.claim(&sub).unwrap();
                    broker.send_failed(&sub, lookup);
                }
            };
            let (outcome, _) =
                tokio::join!(biased; tokio::time::timeout(Duration::from_secs(1), request), fail);
            assert!(matches!(
                outcome,
                Ok(Ok(LookupOutcome::TimedOut { delivered: false }))
            ));
        }
    }

    #[tokio::test]
    async fn claimed_template_can_return_after_the_initial_delivery_deadline() {
        let broker = RefillTemplates::default();
        let id = broker.receive(Some(("p", "v", "public-trace"))).unwrap();
        let request = broker.request(
            id,
            "p",
            "v",
            Duration::from_millis(5),
            Duration::from_secs(1),
        );
        let sdk = async {
            let sub = broker.subscribe(id).unwrap();
            let (lookup, _) = broker.claim(&sub).unwrap();
            tokio::time::sleep(Duration::from_millis(20)).await;
            assert_eq!(
                broker.reply(id, lookup, Ok(Some(json!({"templateId": "synthetic"})))),
                ReplyStatus::Accepted
            );
        };
        let (result, _) = tokio::join!(biased; request, sdk);
        assert!(matches!(result, Ok(LookupOutcome::Received(_))));
    }

    #[tokio::test]
    async fn refill_template_reconnect_handles_failed_send_and_stale_completed_lookup() {
        let broker = RefillTemplates::default();
        let id = broker
            .receive(Some(("patient-a", "visit-a", "public-trace")))
            .unwrap();
        let request = broker.request(
            id,
            "patient-a",
            "visit-a",
            Duration::from_secs(1),
            Duration::from_secs(6),
        );
        let sdk = async {
            let sub = broker.subscribe(id).unwrap();
            let (lookup, _) = broker.claim(&sub).unwrap();
            broker.send_failed(&sub, lookup);
            assert_eq!(broker.claim(&broker.subscribe(id).unwrap()), Some((lookup, 1)));
            assert_eq!(
                broker.reply(id, lookup, Ok(Some(json!({"templateId":"A"})))),
                ReplyStatus::Accepted
            );
            broker.receive(None);
        };
        let (cancelled, ()) = tokio::join!(biased; request, sdk);
        assert!(matches!(cancelled, Ok(LookupOutcome::Inactive)));
    }
}
