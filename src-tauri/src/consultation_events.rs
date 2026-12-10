use std::collections::VecDeque;

use actix_web::http::StatusCode;
use serde_json::{json, Value};

use crate::http_server::ConsultationReferenceFeedbackRequest;
use crate::ConsultationResult;

// Keep the outstanding request even when intermediate receipts fill the replay queue.
#[derive(Default)]
pub(crate) struct ConsultationEvents {
    queue: VecDeque<ConsultationResult>,
    pending_reference: Option<ConsultationResult>,
}

impl ConsultationEvents {
    pub(crate) fn history(&self) -> &VecDeque<ConsultationResult> {
        &self.queue
    }

    pub(crate) fn append_result(&mut self, result: ConsultationResult) {
        self.pending_reference = match result.record["resultType"].as_str() {
            Some("record-confirmed" | "reference-request") => Some(result.clone()),
            _ => None,
        };
        self.push(result);
    }

    fn push(&mut self, result: ConsultationResult) {
        self.queue.push_back(result);
        if self.queue.len() > crate::CONSULTATION_EVENT_QUEUE_LIMIT {
            self.queue.pop_front();
        }
    }

    pub(crate) fn accept_feedback(
        &mut self,
        request: &ConsultationReferenceFeedbackRequest,
        timestamp: u64,
    ) -> Result<Value, FeedbackError> {
        let original = self
            .pending_reference
            .as_ref()
            .ok_or(FeedbackError::Mismatch)?;
        let record = &original.record;
        if original.consultation_id != request.consultation_id
            || record["requestId"].as_str() != Some(&request.request_id)
        {
            return Err(FeedbackError::Mismatch);
        }
        let batch = record["resultType"] == "record-confirmed";
        let reference_type = match (request.reference_type.as_deref(), request.action.as_deref()) {
            (Some(a), Some(b)) if a != b => {
                return Err(FeedbackError::InvalidType(
                    "referenceType and action must match when both are provided",
                ))
            }
            (Some(value), _) | (_, Some(value)) => value,
            (None, None) if batch => "batch",
            _ => {
                return Err(FeedbackError::InvalidType(
                    "referenceType or action is required",
                ))
            }
        };
        if batch && reference_type != "batch" {
            return Err(FeedbackError::InvalidType(
                "record-confirmed feedback only supports batch referenceType",
            ));
        }
        if !batch
            && record
                .get("referenceType")
                .or_else(|| record.get("action"))
                .and_then(Value::as_str)
                != Some(reference_type)
        {
            return Err(FeedbackError::Mismatch);
        }
        let pending = match request.status.as_str() {
            "pending" => true,
            "success" | "failed" | "cancelled" => false,
            _ => return Err(FeedbackError::InvalidStatus),
        };

        // Event IDs include the millisecond timestamp. Consecutive receipts must have distinct cursors.
        let timestamp = match self.queue.back() {
            Some(previous) if previous.record["resultType"] == "reference-feedback" => {
                timestamp.max(previous.timestamp.saturating_add(1))
            }
            _ => timestamp,
        };
        let items = json!(request.items);
        let feedback = json!({
            "consultationId": request.consultation_id,
            "requestId": request.request_id,
            "referenceType": reference_type,
            "action": reference_type,
            "status": request.status,
            "message": request.message,
            "items": items,
            "recognizableItems": if pending { &items } else { &Value::Null },
            "timestamp": timestamp,
        });
        let mut result = original.clone();
        result.status = Some(request.status.clone());
        result.timestamp = timestamp;
        let fields = result
            .record
            .as_object_mut()
            .ok_or(FeedbackError::Mismatch)?;
        // The template binding authorizes the outgoing writeback, not its receipt.
        fields.remove("templateBindingSource");
        fields.insert("resultType".into(), json!("reference-feedback"));
        fields.insert("referenceType".into(), json!(reference_type));
        fields.insert("action".into(), json!(reference_type));
        fields.insert("referenceStatus".into(), json!(request.status));
        fields.insert("referenceItems".into(), items);
        if pending {
            fields.insert(
                "recognizableItems".into(),
                feedback["recognizableItems"].clone(),
            );
        } else {
            fields.remove("recognizableItems");
        }
        if let Some(message) = &request.message {
            fields.insert("referenceMessage".into(), json!(message));
        } else {
            fields.remove("referenceMessage");
        }
        if !pending {
            self.pending_reference = None;
        }
        self.push(result);
        Ok(feedback)
    }
}

#[derive(Debug, PartialEq)]
pub(crate) enum FeedbackError {
    Mismatch,
    InvalidType(&'static str),
    InvalidStatus,
    Unavailable,
}

impl FeedbackError {
    pub(crate) fn response(&self) -> (StatusCode, &'static str, &'static str) {
        match self {
            Self::Mismatch => (
                StatusCode::CONFLICT,
                "REFERENCE_REQUEST_MISMATCH",
                "No matching pending reference request for current consultation result",
            ),
            Self::InvalidType(message) => {
                (StatusCode::BAD_REQUEST, "INVALID_REFERENCE_TYPE", message)
            }
            Self::InvalidStatus => (
                StatusCode::BAD_REQUEST,
                "INVALID_REFERENCE_STATUS",
                "status must be pending, success, failed or cancelled",
            ),
            Self::Unavailable => (
                StatusCode::INTERNAL_SERVER_ERROR,
                "EVENT_STATE_UNAVAILABLE",
                "Consultation event state unavailable",
            ),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::http_server::current_event_id;

    fn original(kind: &str, id: &str, reference_type: &str) -> ConsultationResult {
        ConsultationResult {
            consultation_id: "synthetic-visit".into(),
            status: Some("pending".into()),
            timestamp: 1,
            record: json!({
                "requestId": id, "resultType": kind, "action": reference_type,
                "referenceStatus": "pending", "fieldValues": {"exam": "synthetic text"},
            }),
        }
    }

    fn receipt(id: &str, status: &str) -> ConsultationReferenceFeedbackRequest {
        serde_json::from_value(json!({
            "consultationId": "synthetic-visit", "requestId": id, "status": status
        }))
        .unwrap()
    }

    #[test]
    fn reference_feedback_pending_then_each_terminal_preserves_original_payload_and_distinct_cursors(
    ) {
        for status in ["success", "failed", "cancelled"] {
            let mut events = ConsultationEvents::default();
            let mut outgoing = original("record-confirmed", "r1", "batch");
            outgoing.record["templateBindingSource"] = json!("reception");
            events.append_result(outgoing);
            let mut pending = receipt("r1", "pending");
            pending.items = serde_json::from_value(json!([{"name": "synthetic item"}])).unwrap();
            pending.message = Some("synthetic pending".into());
            let intermediate = events.accept_feedback(&pending, 9).unwrap();
            assert_eq!(intermediate["referenceType"], "batch");
            assert_eq!(
                intermediate["recognizableItems"][0]["name"],
                "synthetic item"
            );
            let pending_cursor = current_event_id(events.queue.back().unwrap());
            assert!(events.queue.back().unwrap().record.get("templateBindingSource").is_none());
            let terminal = receipt("r1", status);
            let accepted = events.accept_feedback(&terminal, 9).unwrap();
            let last = events.queue.back().unwrap();
            assert_eq!(accepted["timestamp"], last.timestamp);
            assert_eq!(last.status.as_deref(), Some(status));
            assert_eq!(last.record["referenceStatus"], status);
            assert_eq!(last.record["fieldValues"]["exam"], "synthetic text");
            assert!(last.record.get("templateBindingSource").is_none());
            assert_eq!(events.queue.front().unwrap().record["templateBindingSource"], "reception");
            assert!(last.record.get("recognizableItems").is_none());
            assert!(last.record.get("referenceMessage").is_none());
            assert_eq!(last.record["referenceItems"], json!([]));
            assert_ne!(pending_cursor, current_event_id(last));
            assert_eq!(
                events.accept_feedback(&terminal, 10),
                Err(FeedbackError::Mismatch)
            );
            assert_eq!(
                events.accept_feedback(&pending, 11),
                Err(FeedbackError::Mismatch)
            );
            assert_eq!(events.queue.len(), 3);
        }
    }

    #[test]
    fn reference_feedback_keeps_original_reference_type_and_rejects_superseded_or_invalid_receipts()
    {
        let mut events = ConsultationEvents::default();
        events.append_result(original("reference-request", "old", "diagnosis"));
        let mut pending = receipt("old", "pending");
        pending.action = Some("diagnosis".into());
        events.accept_feedback(&pending, 2).unwrap();

        let mut final_receipt = receipt("old", "success");
        assert!(matches!(
            events.accept_feedback(&final_receipt, 3),
            Err(FeedbackError::InvalidType(_))
        ));
        final_receipt.reference_type = Some("batch".into());
        assert_eq!(
            events.accept_feedback(&final_receipt, 3),
            Err(FeedbackError::Mismatch)
        );
        final_receipt.reference_type = Some("diagnosis".into());
        final_receipt.status = "unknown".into();
        assert_eq!(
            events.accept_feedback(&final_receipt, 3),
            Err(FeedbackError::InvalidStatus)
        );
        final_receipt.status = "success".into();
        final_receipt.consultation_id = "wrong-visit".into();
        assert_eq!(
            events.accept_feedback(&final_receipt, 3),
            Err(FeedbackError::Mismatch)
        );
        final_receipt.consultation_id = "synthetic-visit".into();
        events.accept_feedback(&final_receipt, 3).unwrap();
        events.append_result(original("record-confirmed", "new", "batch"));
        assert_eq!(
            events.accept_feedback(&pending, 4),
            Err(FeedbackError::Mismatch)
        );
        assert_eq!(
            events.accept_feedback(&final_receipt, 5),
            Err(FeedbackError::Mismatch)
        );
        assert_eq!(events.queue.len(), 4);

        events
            .accept_feedback(&receipt("new", "pending"), 6)
            .unwrap();
        events.append_result(original("cancelled", "new", "batch"));
        assert_eq!(
            events.accept_feedback(&receipt("new", "success"), 7),
            Err(FeedbackError::Mismatch)
        );
    }

    #[test]
    fn reference_feedback_concurrent_terminals_complete_once_even_after_request_left_replay_queue()
    {
        use std::sync::{Arc, Barrier, Mutex};
        let mut events = ConsultationEvents::default();
        events.append_result(original("record-confirmed", "r1", "batch"));
        let pending = receipt("r1", "pending");
        for _ in 0..crate::CONSULTATION_EVENT_QUEUE_LIMIT {
            events.accept_feedback(&pending, 2).unwrap();
        }
        assert!(events
            .queue
            .iter()
            .all(|event| event.record["resultType"] == "reference-feedback"));
        let events = Arc::new(Mutex::new(events));
        let barrier = Arc::new(Barrier::new(2));
        let workers = ["failed", "success"].map(|status| {
            let events = Arc::clone(&events);
            let barrier = Arc::clone(&barrier);
            std::thread::spawn(move || {
                barrier.wait();
                events
                    .lock()
                    .unwrap()
                    .accept_feedback(&receipt("r1", status), 3)
            })
        });
        let outcomes = workers.map(|worker| worker.join().unwrap());
        assert_eq!(outcomes.iter().filter(|outcome| outcome.is_ok()).count(), 1);
        assert!(outcomes.contains(&Err(FeedbackError::Mismatch)));
        let events = events.lock().unwrap();
        assert_eq!(events.queue.len(), crate::CONSULTATION_EVENT_QUEUE_LIMIT);
        assert_eq!(
            events
                .queue
                .iter()
                .filter(|event| event.record["referenceStatus"] != "pending")
                .count(),
            1
        );
    }
}
