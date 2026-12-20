use serde::{Deserialize, Serialize};

/// Audio output bus identifier for future Gamify DJ+ routing (Master Out vs. Headphone Cue/Monitor Out).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum AudioBusId {
    #[default]
    Master,
    CueMonitor,
}

/// Extensible per-deck routing & DJ+ pitch/cue metadata.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeckSlotMeta {
    pub deck_id: String,
    pub bus: AudioBusId,
    /// Tempo/pitch playback ratio (1.0 = normal, 0.84..1.16 typical DJ range).
    pub pitch_ratio: f32,
    pub key_lock: bool,
    pub cue_gain: f32,
}

impl DeckSlotMeta {
    pub fn master_deck(deck_id: impl Into<String>) -> Self {
        Self {
            deck_id: deck_id.into(),
            bus: AudioBusId::Master,
            pitch_ratio: 1.0,
            key_lock: true,
            cue_gain: 0.0,
        }
    }
}

/// Modular DSP processor trait enabling future Gamify DJ+ studio effects
/// (parametric EQ, compressor/limiter, crossfeed, room calibration) and third-party DSP plugins.
pub trait DspProcessor: Send {
    /// Stable unique identifier for this processor stage (e.g. `"builtin.eq10"`, `"djplus.limiter"`).
    fn id(&self) -> &'static str;

    /// Returns true when the processor should be skipped with zero CPU overhead.
    fn is_bypassed(&self) -> bool {
        false
    }

    /// Called whenever output sample rate or channel count changes.
    fn prepare(&mut self, _sample_rate: u32, _channels: u16) {}

    /// Process interleaved audio samples in place (`[L0, R0, L1, R1, ...]`).
    fn process_interleaved(&mut self, samples: &mut [f32]);

    /// Reset internal filter/delay state (e.g., on track seek or flush).
    fn reset(&mut self) {}
}

/// Ordered chain of modular [`DspProcessor`] stages.
#[derive(Default)]
pub struct DspChain {
    processors: Vec<Box<dyn DspProcessor>>,
    sample_rate: u32,
    channels: u16,
}

impl DspChain {
    pub fn new(sample_rate: u32, channels: u16) -> Self {
        Self {
            processors: Vec::new(),
            sample_rate: sample_rate.max(8_000),
            channels: channels.max(1),
        }
    }

    /// Append a processor stage (or replace an existing stage with the same `id()`).
    pub fn upsert(&mut self, mut processor: Box<dyn DspProcessor>) {
        processor.prepare(self.sample_rate, self.channels);
        let id = processor.id();
        if let Some(existing) = self.processors.iter_mut().find(|p| p.id() == id) {
            *existing = processor;
        } else {
            self.processors.push(processor);
        }
    }

    /// Remove a processor stage by its identifier. Returns true if removed.
    pub fn remove_by_id(&mut self, id: &str) -> bool {
        let before = self.processors.len();
        self.processors.retain(|p| p.id() != id);
        self.processors.len() != before
    }

    /// Remove all registered processor stages.
    pub fn clear(&mut self) {
        self.processors.clear();
    }

    /// Returns true when no processor stages are registered.
    pub fn is_empty(&self) -> bool {
        self.processors.is_empty()
    }

    /// Number of registered processor stages (including bypassed stages).
    pub fn len(&self) -> usize {
        self.processors.len()
    }

    /// Ordered list of registered processor IDs (for Signal Path inspection).
    pub fn processor_ids(&self) -> Vec<&'static str> {
        self.processors.iter().map(|p| p.id()).collect()
    }

    /// True if at least one processor in the chain is active (not bypassed).
    pub fn has_active_processors(&self) -> bool {
        self.processors.iter().any(|p| !p.is_bypassed())
    }

    /// Re-prepare all stages for a new stream format.
    pub fn prepare(&mut self, sample_rate: u32, channels: u16) {
        self.sample_rate = sample_rate.max(8_000);
        self.channels = channels.max(1);
        for p in &mut self.processors {
            p.prepare(self.sample_rate, self.channels);
        }
    }

    /// Process interleaved samples through all non-bypassed stages in order.
    pub fn process_interleaved(&mut self, samples: &mut [f32]) {
        for p in &mut self.processors {
            if !p.is_bypassed() {
                p.process_interleaved(samples);
            }
        }
    }

    /// Reset all stages (called on seek or stream discontinuity).
    pub fn reset(&mut self) {
        for p in &mut self.processors {
            p.reset();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct GainStage {
        id: &'static str,
        gain: f32,
        bypassed: bool,
    }

    impl DspProcessor for GainStage {
        fn id(&self) -> &'static str {
            self.id
        }

        fn is_bypassed(&self) -> bool {
            self.bypassed
        }

        fn process_interleaved(&mut self, samples: &mut [f32]) {
            for s in samples.iter_mut() {
                *s *= self.gain;
            }
        }
    }

    #[test]
    fn dsp_chain_applies_ordered_stages_and_respects_bypass() {
        let mut chain = DspChain::new(48_000, 2);
        chain.upsert(Box::new(GainStage {
            id: "stage.half",
            gain: 0.5,
            bypassed: false,
        }));
        chain.upsert(Box::new(GainStage {
            id: "stage.bypassed",
            gain: 10.0,
            bypassed: true,
        }));
        chain.upsert(Box::new(GainStage {
            id: "stage.double",
            gain: 0.5,
            bypassed: false,
        }));

        assert_eq!(
            chain.processor_ids(),
            vec!["stage.half", "stage.bypassed", "stage.double"]
        );
        assert!(chain.has_active_processors());

        let mut samples = [1.0_f32, -1.0, 0.4, -0.4];
        chain.process_interleaved(&mut samples);
        assert!((samples[0] - 0.25).abs() < 1e-6);
        assert!((samples[1] + 0.25).abs() < 1e-6);

        assert!(chain.remove_by_id("stage.double"));
        assert!(!chain.remove_by_id("stage.missing"));
        assert_eq!(chain.processor_ids(), vec!["stage.half", "stage.bypassed"]);
    }

    #[test]
    fn deck_slot_meta_defaults_to_master_bus() {
        let meta = DeckSlotMeta::master_deck("deck-a");
        assert_eq!(meta.bus, AudioBusId::Master);
        assert!((meta.pitch_ratio - 1.0).abs() < 1e-6);
        assert!(meta.key_lock);
    }
}
