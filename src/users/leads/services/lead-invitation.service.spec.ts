import { BadRequestException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { createHash } from 'crypto';
import mongoose from 'mongoose';
import { UserRole } from 'src/shared/interfaces';
import {
  AuditLogActions,
  LeadAssignmentPositions,
  LeadInvitation,
  LeadInvitationStatus,
} from 'src/shared/schema';
import type { UserInviteDto } from 'src/users/dto/user-invite.dto';
import { UsersService } from 'src/users/users.service';
import { CandidateService } from './candidate.service';
import { LeadAuditService } from './lead-audit.service';
import { LeadInvitationService } from './lead-invitation.service';

describe('LeadInvitationService', () => {
  let service: LeadInvitationService;

  const mockLeadInvitationRepo = {
    create: jest.fn(),
    findOne: jest.fn(),
    findOneAndUpdate: jest.fn(),
    deleteOne: jest.fn(),
  };

  const mockCandidateService = {
    markCandidateInvitationAccepted: jest.fn(),
    markCandidateInvitationDeclined: jest.fn(),
  };

  const mockUsersService = {
    isPendingUser: jest.fn(),
    activatePendingUserProfile: jest.fn(),
    deletePendingUser: jest.fn(),
  };

  const mockLeadAuditService = {
    createLog: jest.fn(),
  };

  const sampleInviteDto: UserInviteDto = {
    firstName: 'Ada',
    lastName: 'Lovelace',
    password: 'StrongPassword123!',
    jobTitle: 'Backend Engineer',
    company: 'Inventors',
    technologies: ['TypeScript', 'NestJS'],
    yearsOfExperience: 3,
    linkedinUrl: 'https://linkedin.com/in/ada',
    githubUrl: 'https://github.com/ada',
  };

  beforeEach(async () => {
    jest.clearAllMocks();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        LeadInvitationService,
        { provide: LeadInvitation.name, useValue: mockLeadInvitationRepo },
        { provide: CandidateService, useValue: mockCandidateService },
        { provide: UsersService, useValue: mockUsersService },
        { provide: LeadAuditService, useValue: mockLeadAuditService },
      ],
    }).compile();

    service = module.get<LeadInvitationService>(LeadInvitationService);
  });

  it('generates a hashed token with a 72-hour expiry', async () => {
    const candidateId = new mongoose.Types.ObjectId().toString();
    mockLeadInvitationRepo.create.mockResolvedValueOnce({});

    const before = Date.now();
    const token = await service.generateInviteToken(candidateId);
    const after = Date.now();

    const expectedHash = createHash('sha256').update(token).digest('hex');
    expect(mockLeadInvitationRepo.create).toHaveBeenCalledTimes(1);

    const createdPayload = mockLeadInvitationRepo.create.mock.calls[0][0];
    expect(createdPayload.tokenHash).toBe(expectedHash);
    expect(createdPayload.candidate.toString()).toBe(candidateId);

    const seventyTwoHoursMs = 72 * 60 * 60 * 1000;
    expect(createdPayload.expiresAt.getTime()).toBeGreaterThanOrEqual(
      before + seventyTwoHoursMs,
    );
    expect(createdPayload.expiresAt.getTime()).toBeLessThanOrEqual(
      after + seventyTwoHoursMs,
    );
  });

  it('verifies a valid pending token and includes requiresRegistration', async () => {
    const invitationId = new mongoose.Types.ObjectId();
    const candidateId = new mongoose.Types.ObjectId();
    const expiresAt = new Date(Date.now() + 3600_000);

    mockLeadInvitationRepo.findOne.mockReturnValueOnce({
      populate: jest.fn().mockResolvedValueOnce({
        _id: invitationId,
        status: LeadInvitationStatus.PENDING,
        expiresAt,
        candidate: {
          _id: candidateId,
          email: 'ada@example.com',
          recommendedFor: LeadAssignmentPositions.BACKEND,
        },
      }),
    });
    mockUsersService.isPendingUser.mockResolvedValueOnce(true);

    const result = await service.verifyToken('raw-token');

    expect(result).toEqual({
      valid: true,
      email: 'ada@example.com',
      invitationId: invitationId.toString(),
      candidateId: candidateId.toString(),
      position: LeadAssignmentPositions.BACKEND,
      expiresAt,
      requiresRegistration: true,
    });
  });

  it('activates pending user with UserRole.USER before marking invitation accepted', async () => {
    const invitationId = new mongoose.Types.ObjectId();
    const candidateId = new mongoose.Types.ObjectId();
    const userId = new mongoose.Types.ObjectId().toString();
    const callOrder: string[] = [];

    mockLeadInvitationRepo.findOne.mockReturnValueOnce({
      populate: jest.fn().mockResolvedValueOnce({
        _id: invitationId,
        status: LeadInvitationStatus.PENDING,
        expiresAt: new Date(Date.now() + 3600_000),
        candidate: {
          _id: candidateId,
          email: 'ada@example.com',
          recommendedFor: LeadAssignmentPositions.BACKEND,
        },
      }),
    });
    mockUsersService.isPendingUser.mockResolvedValueOnce(true);
    mockUsersService.activatePendingUserProfile.mockImplementationOnce(
      async () => {
        callOrder.push('activateUser');
        return { userId, email: 'ada@example.com' };
      },
    );
    mockLeadInvitationRepo.findOneAndUpdate.mockImplementationOnce(async () => {
      callOrder.push('claimInvitation');
      return { _id: invitationId, status: LeadInvitationStatus.ACCEPTED };
    });
    mockCandidateService.markCandidateInvitationAccepted.mockImplementationOnce(
      async () => {
        callOrder.push('updateCandidate');
        return true;
      },
    );
    mockLeadAuditService.createLog.mockResolvedValueOnce(undefined);

    const result = await service.acceptInvitation('raw-token', sampleInviteDto);

    expect(result).toEqual({
      updated: true,
      position: LeadAssignmentPositions.BACKEND,
      accountActivated: true,
    });
    expect(mockUsersService.activatePendingUserProfile).toHaveBeenCalledWith(
      'ada@example.com',
      sampleInviteDto,
      UserRole.USER,
    );
    expect(callOrder).toEqual([
      'activateUser',
      'claimInvitation',
      'updateCandidate',
    ]);
    expect(mockLeadAuditService.createLog).toHaveBeenCalledWith(
      expect.objectContaining({
        candidateId: candidateId.toString(),
        actorId: userId,
        action: AuditLogActions.INVITATION_ACCEPTED,
      }),
    );
  });

  it('does not burn the invitation if user activation fails', async () => {
    const invitationId = new mongoose.Types.ObjectId();
    const candidateId = new mongoose.Types.ObjectId();

    mockLeadInvitationRepo.findOne.mockReturnValueOnce({
      populate: jest.fn().mockResolvedValueOnce({
        _id: invitationId,
        status: LeadInvitationStatus.PENDING,
        expiresAt: new Date(Date.now() + 3600_000),
        candidate: {
          _id: candidateId,
          email: 'ada@example.com',
          recommendedFor: LeadAssignmentPositions.BACKEND,
        },
      }),
    });
    mockUsersService.isPendingUser.mockResolvedValueOnce(true);
    mockUsersService.activatePendingUserProfile.mockRejectedValueOnce(
      new BadRequestException('No pending user found'),
    );

    await expect(
      service.acceptInvitation('raw-token', sampleInviteDto),
    ).rejects.toThrow(BadRequestException);

    expect(mockLeadInvitationRepo.findOneAndUpdate).not.toHaveBeenCalled();
    expect(
      mockCandidateService.markCandidateInvitationAccepted,
    ).not.toHaveBeenCalled();
  });

  it('deletes the invitation, marks candidate withdrawn, and removes pending user on decline', async () => {
    const invitationId = new mongoose.Types.ObjectId();
    const candidateId = new mongoose.Types.ObjectId();

    mockLeadInvitationRepo.findOne.mockReturnValueOnce({
      populate: jest.fn().mockResolvedValueOnce({
        _id: invitationId,
        status: LeadInvitationStatus.PENDING,
        expiresAt: new Date(Date.now() + 3600_000),
        candidate: {
          _id: candidateId,
          email: 'ada@example.com',
          recommendedFor: LeadAssignmentPositions.FRONTEND,
        },
      }),
    });
    mockUsersService.isPendingUser.mockResolvedValueOnce(true);
    mockLeadInvitationRepo.deleteOne.mockResolvedValueOnce({ deletedCount: 1 });
    mockCandidateService.markCandidateInvitationDeclined.mockResolvedValueOnce(
      true,
    );
    mockUsersService.deletePendingUser.mockResolvedValueOnce(true);

    const result = await service.declineInvitation('raw-token');

    expect(result).toEqual({
      updated: true,
      position: LeadAssignmentPositions.FRONTEND,
      invitationDeleted: true,
      pendingUserDeleted: true,
    });
    expect(mockLeadInvitationRepo.deleteOne).toHaveBeenCalledWith({
      _id: invitationId,
      status: LeadInvitationStatus.PENDING,
    });
    expect(
      mockCandidateService.markCandidateInvitationDeclined,
    ).toHaveBeenCalledWith(candidateId.toString());
    expect(mockUsersService.deletePendingUser).toHaveBeenCalledWith(
      'ada@example.com',
    );
  });
});
