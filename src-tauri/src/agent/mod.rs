//! Shared Agent implementation. Tauri commands remain in the feature adapters.
pub(crate) mod completion;
pub(crate) mod contracts;
pub(crate) mod learning;
mod policy;
mod prompts;
pub(crate) mod research;
pub(crate) mod runtime;
#[cfg(test)]
mod tests;
pub(crate) mod validation;

mod crawl;
pub(crate) mod pages;

pub(crate) mod illustrations;
mod illustration_backend;

pub(crate) mod sidecar;
pub(crate) mod protocol;
