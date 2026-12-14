//! Flow tests: an offering's whole life, run in one `Env` from the three
//! factories, as the backend drives it on the network. The token, the sale
//! and both distributors are the real WASMs, deployed by the factories;
//! the clock moves in-process. No contract lives here.
#![no_std]

mod test;
