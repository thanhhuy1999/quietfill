// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {ZamaBscConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/interfaces/IERC20Metadata.sol";
import {ERC7984} from "@openzeppelin/confidential-contracts/token/ERC7984/ERC7984.sol";
import {ERC7984ERC20Wrapper} from "@openzeppelin/confidential-contracts/token/ERC7984/extensions/ERC7984ERC20Wrapper.sol";

/// @title  QuietfillWrapper
/// @notice ERC-7984 wrapper around one BEP-20, so that allocations can be delivered confidentially.
contract QuietfillWrapper is ZamaBscConfig, ERC7984ERC20Wrapper {
    constructor(
        IERC20Metadata token
    )
        ERC7984(string.concat("Confidential ", token.name()), string.concat("c", token.symbol()), "")
        ERC7984ERC20Wrapper(token)
    {}
}

/// @title  QuietfillWrapperFactory
/// @notice Deploys exactly one wrapper per BEP-20. The auction only uses wrappers from here, so a seller
///         cannot slip in a wrapper that mints unbacked tokens or leaks amounts.
contract QuietfillWrapperFactory {
    mapping(address token => QuietfillWrapper) public wrapperOf;

    event WrapperDeployed(address indexed token, address indexed wrapper);

    function getOrDeploy(IERC20Metadata token) external returns (QuietfillWrapper wrapper) {
        wrapper = wrapperOf[address(token)];
        if (address(wrapper) == address(0)) {
            wrapper = new QuietfillWrapper(token);
            wrapperOf[address(token)] = wrapper;
            emit WrapperDeployed(address(token), address(wrapper));
        }
    }
}
