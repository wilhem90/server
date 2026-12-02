import handleExchangeRate from "../apis/exchangeRate.js";
import supabase from "../models/supabase/conexion.js";
import transferModel from "../models/supabase/transfer.supabase.js";
import wallet_price_tiers from "../utils/generatePriceTiers.js";
import validateCPF from "../utils/validateDoc.js";
import transporter from "../mails/transporter.js";

async function getCurrentWallet(req) {
  return await wallet_price_tiers.getConfigCost({
    userId: req.user?.id,
    type: req.user?.type,
    code: "money_transfer",
  });
}

function generatePriceTiers(
  minValue,
  maxValue,
  step,
  startPercent,
  endPercent,
) {
  if (minValue < 0 || maxValue <= 0 || step <= 0) {
    throw new Error("Invalid price tier parameters");
  }

  const tiers = [];
  const stepsCount = Math.floor((maxValue - minValue) / step);
  const percentStep = (startPercent - endPercent) / stepsCount;

  for (let i = 0; i <= stepsCount; i++) {
    const tierMin = minValue + i * step;
    const tierMax = i === stepsCount ? Infinity : tierMin + step - 1;
    const percent = startPercent - percentStep * i;
    tiers.push({
      min: tierMin,
      max: tierMax,
      percent: Number(percent.toFixed(2)),
    });
  }

  return tiers;
}

function getPercent(value, tiers = []) {
  const tier = tiers.find((t) => value >= t.min && value <= t.max);
  return tier ? tier.percent : 0;
}

function calculatePrice(value, isReverse = false, tiers = []) {
  const num = typeof value === "string" ? parseFloat(value) : value;

  if (typeof num !== "number" || isNaN(num) || !isFinite(num)) {
    throw new Error("Invalid value for calculation");
  }

  if (!isReverse) {
    const percent = getPercent(num, tiers);
    const result = num + num * percent;
    return result < 10 ? 10 : Number(result.toFixed(2));
  }

  for (const tier of tiers) {
    const original = num / (1 + tier.percent);
    if (original >= tier.min && original <= tier.max) {
      return Number(original.toFixed(2));
    }
  }
  return num;
}

const controllerTransferMoney = {
  createTransfer: async (req, res) => {
    try {
      const {
        client_id,
        doc_id,
        phone_client,
        client_name,
        beneficiary_name,
        account_number,
        operator_name,
        sendValue: rawSendValue,
        pin_transaction,
      } = req.body;

      const { user } = req;

      // ========================================================
      // 1. VALIDAR AUTENTICAÇÃO E DADOS BÁSICOS
      // ========================================================

      if (!user?.id || !user?.wallet_id) {
        return res.status(401).json({
          success: false,
          message: "User or wallet not authenticated.",
        });
      }

      const rawValidateOnly = req.body.validateOnly;
      let validateOnly = true;

      if (rawValidateOnly !== undefined) {
        if (rawValidateOnly === true || rawValidateOnly === "true") {
          validateOnly = true;
        } else if (rawValidateOnly === false || rawValidateOnly === "false") {
          validateOnly = false;
        } else {
          return res.status(400).json({
            success: false,
            message: "validateOnly must be a boolean.",
          });
        }
      }

      if (rawSendValue == null || String(rawSendValue).trim() === "") {
        return res.status(400).json({
          success: false,
          message: "Transfer amount is required.",
        });
      }

      const amount = Number(rawSendValue);

      if (!Number.isFinite(amount) || amount <= 0) {
        return res.status(400).json({
          success: false,
          message: "Invalid transfer amount.",
        });
      }

      // ========================================================
      // 2. OBTER A CONFIGURAÇÃO DE PREÇOS DA CARTEIRA
      // ========================================================

      const tiersPriceCurrentUser = await getCurrentWallet(req);

      if (!Array.isArray(tiersPriceCurrentUser) || !tiersPriceCurrentUser[0]) {
        return res.status(400).json({
          success: false,
          message: "No active price found for the selected wallet.",
        });
      }

      let {
        max_value,
        min_value,
        price_step,
        start_percent,
        end_percent,
        fee_provider,
      } = tiersPriceCurrentUser[0];

      const pricingValues = [
        max_value,
        min_value,
        price_step,
        start_percent,
        end_percent,
        fee_provider,
      ];

      if (pricingValues.some((value) => value == null || value === "")) {
        return res.status(400).json({
          success: false,
          message: "Wallet pricing configuration is incomplete.",
        });
      }

      max_value = Number(max_value);
      min_value = Number(min_value);
      price_step = Number(price_step);

      const startPercent = Number(start_percent) / 100;
      const endPercent = Number(end_percent) / 100;
      const providerPercent = Number(fee_provider) / 100;

      if (
        !Number.isFinite(max_value) ||
        !Number.isFinite(min_value) ||
        !Number.isFinite(price_step) ||
        !Number.isFinite(startPercent) ||
        !Number.isFinite(endPercent) ||
        !Number.isFinite(providerPercent) ||
        min_value <= 0 ||
        max_value < min_value ||
        price_step <= 0 ||
        startPercent < 0 ||
        endPercent < 0 ||
        providerPercent < 0 ||
        providerPercent > 1
      ) {
        return res.status(400).json({
          success: false,
          message: "Invalid wallet pricing configuration.",
        });
      }

      if (amount < min_value || amount > max_value) {
        return res.status(400).json({
          success: false,
          message: `The value must be between R$ ${min_value} and R$ ${max_value}.`,
        });
      }

      // ========================================================
      // 3. OBTER A TAXA DE CÂMBIO
      // ========================================================

      const exchangeRateData = await handleExchangeRate();
      const exchangeRate = Number(exchangeRateData?.value);

      if (!Number.isFinite(exchangeRate) || exchangeRate <= 0) {
        return res.status(503).json({
          success: false,
          message: "A valid exchange rate is not available.",
        });
      }

      // ========================================================
      // 4. CALCULAR TAXAS E VALOR RECEBIDO
      // ========================================================

      const roundMoney = (value) => Number(Number(value).toFixed(2));

      const tiers = generatePriceTiers(
        min_value,
        max_value,
        price_step,
        startPercent,
        endPercent,
      );

      const calculatedPrice = Number(calculatePrice(amount, false, tiers));

      if (!Number.isFinite(calculatedPrice) || calculatedPrice < amount) {
        return res.status(500).json({
          success: false,
          message: "Unable to calculate the transfer fee.",
        });
      }

      const feeAmount = roundMoney(calculatedPrice - amount);

      // Parte da taxa destinada ao provedor.
      const providerFeeAmount = roundMoney(feeAmount * providerPercent);

      // Parte restante da taxa destinada à empresa.
      const companyFeeAmount = roundMoney(feeAmount - providerFeeAmount);

      const sendValueWithTax = roundMoney(amount - feeAmount);

      if (sendValueWithTax <= 0) {
        return res.status(400).json({
          success: false,
          message: "The transfer amount must exceed the fee.",
        });
      }

      const receivedValue = roundMoney(sendValueWithTax * exchangeRate);

      const dataToSend = {
        sendValue: amount,
        sendCurrency: user.wallet_currency ?? "BRL",
        fee: feeAmount.toFixed(2),
        fee_company: companyFeeAmount.toFixed(2),
        fee_provider: providerFeeAmount.toFixed(2),
        sendValueWithTax: sendValueWithTax.toFixed(2),
        estimated: receivedValue.toFixed(2),
        receivedCurrency: "HTG",
        exchangeRate,
      };

      // ========================================================
      // 5. MODO DE VALIDAÇÃO: NÃO GRAVAR NADA
      // ========================================================

      if (validateOnly) {
        return res.status(200).json({
          success: true,
          data: dataToSend,
        });
      }

      // Verificar se client_name é texto válido ou um numero de celular remove all digits
      if (
        typeof client_name !== "string" ||
        client_name.trim() === "" ||
        typeof client_name !== "string" ||
        !(
          /^[A-Za-zÀ-ÿ\s]+$/.test(client_name) ||
          !isNaN(Number(client_name.replaceAll(/\D/g, "")))
        )
      ) {
        return res.status(400).json({
          success: false,
          message: "Invalid client name.",
        });
      }

      // ========================================================
      // 6. VALIDAR DADOS DA TRANSFERÊNCIA
      // ========================================================

      const requiredFields = {
        beneficiary_name,
        account_number,
        operator_name,
      };

      const missingFields = Object.entries(requiredFields)
        .filter(([, value]) => value == null || String(value).trim() === "")
        .map(([field]) => field);

      if (missingFields.length > 0) {
        return res.status(400).json({
          success: false,
          message: `Required fields missing: ${missingFields.join(", ")}`,
        });
      }

      const normalizedOperator = String(operator_name).trim().toLowerCase();

      if (!["moncash", "natcash"].includes(normalizedOperator)) {
        return res.status(400).json({
          success: false,
          message: "Invalid transfer operator.",
        });
      }

      // ========================================================
      // 7. ENCONTRAR OU ATUALIZAR O CLIENTE
      // ========================================================

      let clientId = client_id ?? null;

      if (clientId !== null && clientId !== "") {
        // O ID informado deve corresponder a um cliente existente.
        const { data: existingById, error: findByIdError } = await supabase
          .from("clients")
          .select("id, doc_id")
          .eq("id", clientId)
          .maybeSingle();

        if (findByIdError) {
          console.error("Error finding client by ID:", findByIdError);

          return res.status(500).json({
            success: false,
            message: "Unable to retrieve the selected client.",
          });
        }

        if (!existingById) {
          return res.status(400).json({
            success: false,
            message: "The selected client does not exist.",
          });
        }

        // Evita associar um ID de cliente a outro documento.
        if (
          doc_id &&
          String(existingById.doc_id ?? "").replace(/\D/g, "") !==
            String(doc_id).replace(/\D/g, "")
        ) {
          return res.status(400).json({
            success: false,
            message: "The client ID and document do not match.",
          });
        }

        clientId = existingById.id;
      } else {
        const normalizedDocId = validateCPF(doc_id) || "";

        if (!normalizedDocId) {
          return res.status(400).json({
            success: false,
            message: "Invalid client document (CPF).",
          });
        }

        const normalizedClientName =
          typeof client_name === "string" ? client_name.trim() : "";

        if (!normalizedDocId || !normalizedClientName) {
          return res.status(400).json({
            success: false,
            message: "Client document and name are required.",
          });
        }

        const { data: existingClient, error: findClientError } = await supabase
          .from("clients")
          .select("id, inserted_by")
          .eq("doc_id", normalizedDocId)
          .maybeSingle();

        if (findClientError) {
          console.error("Error finding client:", findClientError);

          return res.status(500).json({
            success: false,
            message: "Unable to retrieve client information.",
          });
        }

        // Role "user" may only edit clients it registered itself;
        // for others' clients the existing record is reused unchanged.
        const canEditClient =
          existingClient &&
          (user.type !== "user" || existingClient.inserted_by === user.id);

        if (existingClient && !canEditClient) {
          clientId = existingClient.id;
        } else if (existingClient) {
          // Atualiza somente os dados do cliente.
          // Preserva inserted_by e created_at.
          const { data: updatedClient, error: updateClientError } =
            await supabase
              .from("clients")
              .update({
                client_name: normalizedClientName,
                phone: phone_client ?? null,
                status: "active",
              })
              .eq("id", existingClient.id)
              .select("id")
              .single();

          if (updateClientError) {
            console.error("Error updating client:", updateClientError);

            return res.status(500).json({
              success: false,
              message: "Unable to update the client.",
            });
          }

          clientId = updatedClient.id;
        } else {
          const { data: newClient, error: insertClientError } = await supabase
            .from("clients")
            .insert({
              client_name: normalizedClientName,
              phone: phone_client ?? null,
              doc_id: normalizedDocId,
              inserted_by: user.id,
              status: "active",
            })
            .select("id")
            .single();

          if (insertClientError) {
            // Outro pedido pode ter cadastrado o mesmo documento
            // entre a consulta e a inserção.
            if (insertClientError.code === "23505") {
              const { data: concurrentClient, error: retryError } =
                await supabase
                  .from("clients")
                  .select("id")
                  .eq("doc_id", normalizedDocId)
                  .maybeSingle();

              if (retryError || !concurrentClient) {
                console.error(
                  "Error resolving concurrent client insert:",
                  retryError || insertClientError,
                );

                return res.status(409).json({
                  success: false,
                  message: "Client registration conflict. Please retry.",
                });
              }

              clientId = concurrentClient.id;
            } else {
              console.error("Error inserting client:", insertClientError);

              return res.status(500).json({
                success: false,
                message: "Unable to register the client.",
              });
            }
          } else {
            clientId = newClient.id;
          }
        }
      }

      // ========================================================
      // 8. CRIAR A TRANSFERÊNCIA
      // ========================================================

      // Check type not employee or user cannot create transfer for themselves
      if (!["user", "employee", "company"].includes(user.type)) {
        return res.status(400).json({
          success: false,
          message: "Only users, employees, and companies can create transfers.",
        });
      }

      const transfer = await transferModel.createTransfer({
        walletId: user.wallet_id,
        profileId: user.id,
        actorId: user.id,
        pin_transaction,
        doc_id: doc_id ? String(doc_id).replace(/\D/g, "") : null,
        client_name: client_name ?? null,
        client_id: clientId,
        phone: phone_client ?? null,
        beneficiary_name: String(beneficiary_name).trim(),
        account_number: String(account_number).trim(),
        operator_name: normalizedOperator,
        sendValue: amount,
        sendCurrency: user.wallet_currency ?? "BRL",
        fee: dataToSend.fee,
        feeCommission: dataToSend.fee_company,
        feeProvider: dataToSend.fee_provider,
        exchangeRate: dataToSend.exchangeRate,
        receivedValue: dataToSend.estimated,
        receivedCurrency: dataToSend.receivedCurrency,
        neededWallet: user.need_wallet,
      });

      if (!transfer?.success || !transfer?.data?.id) {
        return res.status(400).json({
          success: false,
          message: transfer?.error || "Failed to create the transfer.",
        });
      }

      // ========================================================
      // 9. RESPOSTA

      const { data: payerEmail } = await supabase.rpc("get_payer", {
        p_wallet_id: user.wallet_id
      });

      const html = `
      <h3>New Transfer Created</h3>
      <p>Beneficiary: <strong>${beneficiary_name}</strong></p>
      <p>Account Number: <strong>${account_number}</strong></p>
      <p>Operator: <strong>${normalizedOperator}</strong></p>
      <p>Estimated: <strong>${dataToSend.estimated}</strong></p>
      <p>Received Currency: <strong>${dataToSend.receivedCurrency}</strong></p>
    `;

      if (payerEmail?.[0]?.email) {
        await transporter.sendMail({
          from: process.env.SMTP_USER_HOSTINGER,
          to: payerEmail?.[0]?.email,
          subject: "New transfer to deliver",
          html,
        });
      }

      // ========================================================

      return res.status(201).json({
        success: true,
        data: {
          id: transfer.data.id,
          client_id: clientId,
          ...dataToSend,
        },
      });
    } catch (error) {
      console.error("createTransfer error:", error);

      return res.status(500).json({
        success: false,
        message: "An unexpected error occurred while creating the transfer.",
        error: error.message
      });
    }
  },

  // Busca beneficiário pelo número da conta
  getBeneficiaryByAccountNumber: async (req, res) => {
    try {
      const accountNumber = req.params.accountNumber;

      if (!accountNumber) {
        return res.status(400).json({
          success: false,
          message: "Número da conta é obrigatório",
        });
      }

      const requestBene =
        await transferModel.getBeneficiaryByAccountNumber(accountNumber);

      if (!requestBene.success) {
        return res.status(404).json({
          success: false,
          message: requestBene.message || "Beneficiário não encontrado",
        });
      }

      // Caso contrário, retorna o beneficiário
      return res.status(200).json({
        success: true,
        beneficiary: requestBene.data,
      });
    } catch (error) {
      console.error("Erro ao buscar beneficiário:", error);
      return res.status(500).json({
        success: false,
        message: error.message,
      });
    }
  },

  getTransfers: async (req, res) => {
    try {
      const { user } = req;
      const {
        clientId,
        limit = "50",
        offset = "0",
        startDate,
        endDate,
      } = req.query;

      const parseDate = (value, endOfDay = false) => {
        if (!value) return null;

        const match = /^(\d{2})-(\d{2})-(\d{4})$/.exec(value);
        if (!match) return null;

        const [, day, month, year] = match;
        const date = new Date(
          Date.UTC(
            Number(year),
            Number(month) - 1,
            Number(day),
            endOfDay ? 23 : 0,
            endOfDay ? 59 : 0,
            endOfDay ? 59 : 0,
            endOfDay ? 999 : 0,
          ),
        );

        // Rejeita datas impossíveis, como 31-02-2026
        if (
          date.getUTCDate() !== Number(day) ||
          date.getUTCMonth() !== Number(month) - 1 ||
          date.getUTCFullYear() !== Number(year)
        ) {
          return null;
        }

        return date.toISOString();
      };

      const parsedStartDate = parseDate(startDate);
      const parsedEndDate = parseDate(endDate, true);

      if ((startDate && !parsedStartDate) || (endDate && !parsedEndDate)) {
        return res.status(400).json({
          success: false,
          message: "Data inválida. Use o formato DD-MM-YYYY.",
        });
      }

      if (
        parsedStartDate &&
        parsedEndDate &&
        new Date(parsedStartDate) > new Date(parsedEndDate)
      ) {
        return res.status(400).json({
          success: false,
          message: "A data inicial não pode ser posterior à data final.",
        });
      }

      const parsedLimit = Number.parseInt(limit, 10);
      const parsedOffset = Number.parseInt(offset, 10);

      const safeLimit = Math.min(
        Math.max(Number.isNaN(parsedLimit) ? 50 : parsedLimit, 1),
        200,
      );

      const safeOffset = Math.max(
        Number.isNaN(parsedOffset) ? 0 : parsedOffset,
        0,
      );

      const transfers = await transferModel.getTransfers({
        walletId: user.wallet_id,
        employeeId: user.id,
        clientId: clientId || null,
        limit: safeLimit,
        offset: safeOffset,
        startDate: parsedStartDate,
        endDate: parsedEndDate,
      });

      if (!transfers.success) {
        return res.status(400).json({
          success: false,
          message:
            transfers.error ||
            transfers.message ||
            "Erro ao buscar transferências.",
        });
      }

      return res.status(200).json({
        success: true,
        transfers: transfers.data ?? [],
      });
    } catch (error) {
      console.error("Erro ao buscar transferências:", error);

      return res.status(500).json({
        success: false,
        message: error.message || "Erro interno ao buscar transferências.",
      });
    }
  },

  getTransferById: async (req, res) => {
    try {
      const transferId = req.params.id;

      if (!transferId) {
        return res.status(400).json({
          success: false,
          message: "ID da transferência é obrigatório",
        });
      }

      const requestTransfer = await transferModel.getTransferById(transferId);

      if (!requestTransfer.success) {
        return res.status(404).json({
          success: false,
          message: requestTransfer.error || "Transferência não encontrada",
        });
      }

      return res.status(200).json({
        success: true,
        transfer: requestTransfer.data,
      });
    } catch (error) {
      console.error("Erro ao buscar transferência:", error);
      return res.status(500).json({
        success: false,
        message: error.message || "Erro interno ao buscar transferência",
      });
    }
  },

  updateTransfer: async (req, res) => {
    try {
      const { status, transferId, transferExterneId } = req.body;

      const agentId = req.user?.id;

      if (
        ![
          "pending",
          "completed",
          "processing",
          "cancelled",
          "success",
          "disputing",
          "refunded",
          "failed",
          "delivered",
        ].includes(status)
      ) {
        return res.status(400).json({
          success: false,
          message: "Status inválido",
        });
      }

      if (!transferId) {
        return res.status(400).json({
          success: false,
          message: "ID da transferência é obrigatório",
        });
      }

      if (!agentId) {
        return res.status(400).json({
          success: false,
          message: "ID do agente é obrigatório",
        });
      }

      if (status === "delivered" && !transferExterneId) {
        return res.status(400).json({
          success: false,
          message:
            "ID externo da transferência é obrigatório ao marcar como entregue",
        });
      }

      const updateResult = await transferModel.updateTransfer({
        status,
        transferId,
        agentId,
        transferExterneId,
      });

      console.log("updateResult:", updateResult);

      if (!updateResult.success) {
        return res.status(400).json({
          success: false,
          message: updateResult.error || "Erro ao atualizar transferência",
        });
      }

      return res.status(200).json({
        success: true,
        message: "Transferência atualizada com sucesso",
      });
    } catch (error) {
      console.error("Erro ao atualizar transferência:", error);
      return res.status(500).json({
        success: false,
        message: error.message || "Erro interno ao atualizar transferência",
      });
    }
  },
};

export default controllerTransferMoney;
